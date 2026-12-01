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
import time
from pathlib import Path

import numpy as np
import sklearn
from catboost import CatBoostClassifier, CatBoostRanker, Pool
from sklearn.metrics import average_precision_score, brier_score_loss, log_loss, roc_auc_score

EXPECTED_SHA = "f9923205db04e0356b0df078c138b8862987b42bbf81b7e329d29179392f8a77"
EXPECTED_ROWS = 32300
DAY_MS = 86_400_000
RANKING_BUCKET_MS = 15 * 60_000
# This experiment aligns pair construction with executable profitability:
# profitable-after-cost candidates outrank non-profitable candidates first,
# then profitable candidates are ordered by their positive net return.
RANKER_PAIR_STRATEGY = "PROFITABILITY_TOPK_V2"
RANKER_MINIMUM_RETURN_GAP_PCT = 0.50
RANKER_MAX_PAIRS_PER_TIMESTAMP = 16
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
POSITIVE_RETURN_CATBOOST_GRID = [
    {"iterations": 150, "depth": 3, "learning_rate": 0.03, "l2_leaf_reg": 5},
    {"iterations": 300, "depth": 3, "learning_rate": 0.03, "l2_leaf_reg": 5},
    {"iterations": 150, "depth": 4, "learning_rate": 0.03, "l2_leaf_reg": 5},
    {"iterations": 300, "depth": 4, "learning_rate": 0.03, "l2_leaf_reg": 5},
    {"iterations": 150, "depth": 5, "learning_rate": 0.03, "l2_leaf_reg": 10},
    {"iterations": 300, "depth": 5, "learning_rate": 0.03, "l2_leaf_reg": 10},
    {"iterations": 200, "depth": 4, "learning_rate": 0.05, "l2_leaf_reg": 10},
    {"iterations": 200, "depth": 5, "learning_rate": 0.05, "l2_leaf_reg": 10},
]
RANKER_SCORE_SCALE_GRID = [0.05, 0.10, 0.15, 0.20, 0.30, 0.40, 0.50, 0.65, 0.80, 1.00]
PROFITABILITY_GATE_THRESHOLD_GRID = [0.50, 0.45, 0.40, 0.35, 0.30, 0.25, 0.20, 0.15, 0.10, 0.05]
MIN_PROFITABILITY_ELIGIBLE_DECISION_GROUPS = 20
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

_PROGRESS_START = time.monotonic()

def progress(message: str) -> None:
    elapsed = time.monotonic() - _PROGRESS_START
    print(f"TRAIN_PROGRESS elapsed_s={elapsed:.1f} {message}", flush=True)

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
    """Materialize only the outer-training rows; validation/holdout values stay sealed."""
    days = sorted({(int(row["at"]) // DAY_MS) * DAY_MS for row in rows})
    if len(days) < 8:
        raise RuntimeError("INSUFFICIENT_UTC_DAYS")
    train_end = int(len(days) * 0.60)
    validation_end = int(len(days) * 0.80)
    train_days = set(days[:train_end])
    validation_days = set(days[train_end + 1:validation_end])
    holdout_days = set(days[validation_end + 1:])
    purge_days = days[train_end:train_end + 1] + days[validation_end:validation_end + 1]
    if not train_days or not validation_days or not holdout_days or len(purge_days) != 2:
        raise RuntimeError("EMPTY_PURGED_PARTITION")
    validation_start = min(validation_days)
    train = [
        row for row in rows
        if (int(row["at"]) // DAY_MS) * DAY_MS in train_days
    ]
    # Count validation and holdout rows from timestamps only. Their features,
    # outcomes and returns are not materialized, scored, or used.
    validation_row_count = sum(
        1 for row in rows
        if (int(row["at"]) // DAY_MS) * DAY_MS in validation_days
    )
    holdout_row_count = sum(
        1 for row in rows
        if (int(row["at"]) // DAY_MS) * DAY_MS in holdout_days
    )
    if not train or validation_row_count < 1 or holdout_row_count < 1:
        raise RuntimeError("EMPTY_PURGED_PARTITION")
    maximum_training_resolved_at = max(int(row["resolved_at"]) for row in train)
    maximum_training_at = max(int(row["at"]) for row in train)
    if maximum_training_resolved_at >= validation_start:
        raise RuntimeError("OUTER_TRAIN_LABEL_MATURITY_FAILURE")
    if validation_start - maximum_training_at < DAY_MS:
        raise RuntimeError("OUTER_PURGE_BOUNDARY_FAILURE")
    partition = {
        "total_days": len(days),
        "train_days": len(train_days),
        "validation_days": len(validation_days),
        "purged_days": len(purge_days),
        "holdout_days": len(holdout_days),
        "training_rows": len(train),
        "validation_rows_counted_from_timestamps_only": validation_row_count,
        "holdout_rows_counted_from_timestamps_only": holdout_row_count,
        "validation_values_materialized": False,
        "holdout_values_materialized": False,
        "maximum_training_label_resolved_at": maximum_training_resolved_at,
        "validation_start_at": validation_start,
    }
    return train, partition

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

def xy(rows, *, require_two_classes=True):
    X = np.asarray([vector(r) for r in rows], dtype=np.float64)
    y = np.asarray([int(r["target"]) for r in rows], dtype=np.int8)
    if X.shape != (len(rows), 696) or (
        require_two_classes and len(np.unique(y)) != 2
    ):
        raise RuntimeError("FEATURE_MATRIX_OR_CLASS_SUPPORT_INVALID")
    return X, y


def positive_net_return_target_rows(rows, round_trip_cost_bps=30, *,
                                    require_two_classes=True):
    """Clone rows with a binary label for positive return after round-trip cost."""
    if (not math.isfinite(float(round_trip_cost_bps))
            or float(round_trip_cost_bps) < 0):
        raise RuntimeError("POSITIVE_NET_RETURN_COST_CONFIGURATION_INVALID")
    cost_pct = float(round_trip_cost_bps) / 100.0
    converted = []
    for row in rows:
        realized = row.get("realized_return_pct")
        if (not isinstance(realized, (int, float)) or isinstance(realized, bool)
                or not math.isfinite(float(realized))):
            raise RuntimeError("POSITIVE_NET_RETURN_TARGET_EVIDENCE_INVALID")
        clone = dict(row)
        clone["target"] = int(float(realized) > cost_pct)
        converted.append(clone)
    if require_two_classes and len({int(row["target"]) for row in converted}) != 2:
        raise RuntimeError("POSITIVE_NET_RETURN_TARGET_CLASS_SUPPORT_INSUFFICIENT")
    return converted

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
                    minimum_return_gap_pct=RANKER_MINIMUM_RETURN_GAP_PCT,
                    max_pairs_per_timestamp=RANKER_MAX_PAIRS_PER_TIMESTAMP,
                    pair_strategy=RANKER_PAIR_STRATEGY):
    """Score rank quality on the same profitability-aligned pairs used in fit."""
    if len(rows) != len(logits) or len(rows) < 20:
        return {"status": "UNAVAILABLE", "reason": "ROWS_OR_LOGITS_INVALID",
                "comparison_pairs": 0, "pairwise_accuracy_pct": None,
                "pairwise_log_loss": None}
    if (not math.isfinite(float(round_trip_cost_bps)) or round_trip_cost_bps < 0
            or not math.isfinite(float(minimum_return_gap_pct))
            or minimum_return_gap_pct < 0
            or not isinstance(max_pairs_per_timestamp, int)
            or max_pairs_per_timestamp < 1
            or pair_strategy not in ("RETURN_EXTREMES_V1", "PROFITABILITY_TOPK_V2")):
        return {"status": "UNAVAILABLE", "reason": "PAIR_POLICY_INVALID",
                "comparison_pairs": 0, "pairwise_accuracy_pct": None,
                "pairwise_log_loss": None}
    if any(not math.isfinite(float(value)) or abs(float(value)) > 30 for value in logits):
        return {"status": "UNAVAILABLE", "reason": "MODEL_LOGIT_INVALID",
                "comparison_pairs": 0, "pairwise_accuracy_pct": None,
                "pairwise_log_loss": None}
    if any(not isinstance(row.get("realized_return_pct"), (int, float))
           or isinstance(row.get("realized_return_pct"), bool)
           or not math.isfinite(float(row["realized_return_pct"])) for row in rows):
        return {"status": "UNAVAILABLE", "reason": "REALIZED_RETURN_EVIDENCE_INVALID",
                "comparison_pairs": 0, "pairwise_accuracy_pct": None,
                "pairwise_log_loss": None}

    group_ids, pairs = build_return_rank_pairs(
        rows, round_trip_cost_bps=round_trip_cost_bps,
        minimum_return_gap_pct=minimum_return_gap_pct,
        max_pairs_per_timestamp=max_pairs_per_timestamp,
        pair_strategy=pair_strategy,
    )
    cost_pct = float(round_trip_cost_bps) / 100.0
    groups = {}
    for index, bucket in enumerate(group_ids):
        groups.setdefault(bucket, []).append(index)
    positive_opportunity_groups = sum(
        1 for indexes in groups.values()
        if any(float(rows[i]["realized_return_pct"]) - cost_pct > 0 for i in indexes)
    )
    mixed_decision_groups = sum(
        1 for indexes in groups.values()
        if (any(float(rows[i]["realized_return_pct"]) - cost_pct > 0 for i in indexes)
            and any(float(rows[i]["realized_return_pct"]) - cost_pct <= 0 for i in indexes))
    )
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
    positive_vs_non_positive = 0
    positive_vs_positive = 0
    for high, low in pairs:
        high_net = float(rows[high]["realized_return_pct"]) - cost_pct
        low_net = float(rows[low]["realized_return_pct"]) - cost_pct
        if high_net > 0 and low_net <= 0:
            positive_vs_non_positive += 1
        elif high_net > 0 and low_net > 0:
            positive_vs_positive += 1
        margin = float(logits[high]) - float(logits[low])
        loss += max(0.0, -margin) + math.log1p(math.exp(-abs(margin)))
        correct += 1.0 if margin > 0 else 0.5 if margin == 0 else 0.0
    return {
        "status": "AVAILABLE",
        "decision_group_count": len(groups),
        "comparison_pairs": len(pairs),
        "pairwise_accuracy_pct": round(100.0 * correct / len(pairs), 4),
        "pairwise_log_loss": round(loss / len(pairs), 8),
        "pair_strategy": pair_strategy,
        "round_trip_cost_bps": round_trip_cost_bps,
        "minimum_return_gap_pct": minimum_return_gap_pct,
        "maximum_pairs_per_timestamp": max_pairs_per_timestamp,
        "positive_opportunity_groups": positive_opportunity_groups,
        "mixed_decision_groups": mixed_decision_groups,
        "positive_vs_non_positive_pairs": positive_vs_non_positive,
        "positive_vs_positive_pairs": positive_vs_positive,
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
                            minimum_return_gap_pct=RANKER_MINIMUM_RETURN_GAP_PCT,
                            max_pairs_per_timestamp=RANKER_MAX_PAIRS_PER_TIMESTAMP,
                            pair_strategy=RANKER_PAIR_STRATEGY):
    """Build deterministic within-timestamp pairs using the declared return policy."""
    cost_pct = float(round_trip_cost_bps) / 100.0
    if (not math.isfinite(cost_pct) or cost_pct < 0
            or not math.isfinite(float(minimum_return_gap_pct))
            or minimum_return_gap_pct < 0
            or not isinstance(max_pairs_per_timestamp, int)
            or max_pairs_per_timestamp < 1
            or pair_strategy not in ("RETURN_EXTREMES_V1", "PROFITABILITY_TOPK_V2")):
        raise RuntimeError("RANKER_PAIR_POLICY_INVALID")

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
        if pair_strategy == "RETURN_EXTREMES_V1":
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
                            "high_index": better["index"], "low_index": worse["index"],
                            "high_id": better["id"], "low_id": worse["id"],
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
            continue

        # PROFITABILITY_TOPK_V2 has two explicit duties:
        # 1) select a positive-after-cost opportunity over a non-positive one;
        # 2) order positive-after-cost opportunities by net return.
        positive = [item for item in items if item["net_return_pct"] > 0]
        non_positive = [item for item in items if item["net_return_pct"] <= 0]
        boundary_candidates = []
        for better in positive:
            for worse in non_positive:
                gap = better["net_return_pct"] - worse["net_return_pct"]
                if gap >= minimum_return_gap_pct:
                    boundary_candidates.append({
                        "high_index": better["index"], "low_index": worse["index"],
                        "high_id": better["id"], "low_id": worse["id"],
                        "return_gap_pct": round(gap, 8),
                        "pair_type": "POSITIVE_VS_NON_POSITIVE",
                    })

        ranked_positive = sorted(positive, key=lambda item: (
            -item["net_return_pct"], item["symbol"], item["id"]
        ))
        positive_order_candidates = []
        for high_index in range(len(ranked_positive)):
            for low_index in range(high_index + 1, len(ranked_positive)):
                better = ranked_positive[high_index]
                worse = ranked_positive[low_index]
                gap = better["net_return_pct"] - worse["net_return_pct"]
                if gap >= minimum_return_gap_pct:
                    positive_order_candidates.append({
                        "high_index": better["index"], "low_index": worse["index"],
                        "high_id": better["id"], "low_id": worse["id"],
                        "return_gap_pct": round(gap, 8),
                        "pair_type": "POSITIVE_VS_POSITIVE",
                    })

        order_key = lambda pair: (
            -pair["return_gap_pct"], pair["high_id"], pair["low_id"]
        )
        boundary_candidates.sort(key=order_key)
        positive_order_candidates.sort(key=order_key)

        def spread_sample(candidates, limit):
            count = min(limit, len(candidates))
            if count <= 0:
                return []
            return [
                candidates[math.floor((index + 0.5) * len(candidates) / count)]
                for index in range(count)
            ]

        boundary_budget = math.ceil(max_pairs_per_timestamp / 2)
        positive_order_budget = math.floor(max_pairs_per_timestamp / 2)
        selected_boundary = spread_sample(boundary_candidates, boundary_budget)
        selected_positive_order = spread_sample(
            positive_order_candidates, positive_order_budget
        )
        selected_keys = {
            (pair["high_id"], pair["low_id"])
            for pair in selected_boundary + selected_positive_order
        }
        remaining = (
            max_pairs_per_timestamp
            - len(selected_boundary) - len(selected_positive_order)
        )
        if remaining > 0:
            refill = sorted(
                [
                    pair for pair in boundary_candidates + positive_order_candidates
                    if (pair["high_id"], pair["low_id"]) not in selected_keys
                ],
                key=order_key,
            )
            for pair in refill[:remaining]:
                if pair["pair_type"] == "POSITIVE_VS_NON_POSITIVE":
                    selected_boundary.append(pair)
                else:
                    selected_positive_order.append(pair)
        pairs.extend(
            (pair["high_index"], pair["low_index"])
            for pair in selected_boundary + selected_positive_order
        )
    return group_ids, pairs

def split_ranker_training_stages(rows):
    """Split fit, checkpoint development, independent confirmation and policy selection.

    Each boundary has a complete UTC-day purge, and each stage must be label-mature
    before the following stage starts. The confirmation block prevents choosing a
    checkpoint solely because it fits one short early-stop window.
    """
    days = sorted({(int(row["at"]) // DAY_MS) * DAY_MS for row in rows})
    if len(days) < 30:
        raise RuntimeError("RANKER_TRAINING_STAGE_CHRONOLOGY_TOO_SHORT")
    fit_end = max(5, math.floor(len(days) * 0.55))
    development_end = max(fit_end + 5, math.floor(len(days) * 0.68))
    confirmation_end = max(development_end + 5, math.floor(len(days) * 0.81))
    if (fit_end + 1 >= development_end or
            development_end + 1 >= confirmation_end or
            confirmation_end + 1 >= len(days)):
        raise RuntimeError("RANKER_TRAINING_STAGE_BOUNDARIES_INVALID")

    fit_days = set(days[:fit_end])
    development_days = set(days[fit_end + 1:development_end])
    confirmation_days = set(days[development_end + 1:confirmation_end])
    selection_days = set(days[confirmation_end + 1:])
    purge_days = {
        days[fit_end], days[development_end], days[confirmation_end]
    }
    fit_rows = [r for r in rows if (int(r["at"]) // DAY_MS) * DAY_MS in fit_days]
    development_rows = [
        r for r in rows
        if (int(r["at"]) // DAY_MS) * DAY_MS in development_days
    ]
    confirmation_rows = [
        r for r in rows
        if (int(r["at"]) // DAY_MS) * DAY_MS in confirmation_days
    ]
    selection_rows = [
        r for r in rows if (int(r["at"]) // DAY_MS) * DAY_MS in selection_days
    ]
    purged_rows = [
        r for r in rows if (int(r["at"]) // DAY_MS) * DAY_MS in purge_days
    ]
    if (len(fit_rows) < 100 or len(development_rows) < 50
            or len(confirmation_rows) < 50 or len(selection_rows) < 50
            or not purged_rows):
        raise RuntimeError("RANKER_TRAINING_STAGE_PARTITION_TOO_SMALL")

    stages = [fit_rows, development_rows, confirmation_rows, selection_rows]
    if any(
        max(int(row["resolved_at"]) for row in left) >=
        min(int(row["at"]) for row in right)
        for left, right in zip(stages, stages[1:])
    ):
        raise RuntimeError("RANKER_TRAINING_STAGE_LABEL_MATURITY_FAILURE")
    if any(
        min(int(row["at"]) for row in right) -
        max(int(row["at"]) for row in left) < DAY_MS
        for left, right in zip(stages, stages[1:])
    ):
        raise RuntimeError("RANKER_TRAINING_STAGE_PURGE_FAILURE")
    return fit_rows, development_rows, confirmation_rows, selection_rows, purged_rows


def select_dual_metric_ranker_checkpoint(rows, staged_checkpoints, logistic_logits, *,
                                         round_trip_cost_bps=30,
                                         minimum_return_gap_pct=RANKER_MINIMUM_RETURN_GAP_PCT,
                                         max_pairs_per_timestamp=RANKER_MAX_PAIRS_PER_TIMESTAMP,
                                         pair_strategy=RANKER_PAIR_STRATEGY):
    """Choose a PairLogit checkpoint only on the purged early-stop block.

    The fixed Logistic anchor and every candidate use the exact same
    profitability-aligned pairs. A qualifying checkpoint must improve both
    pairwise accuracy and pairwise log-loss; when none qualifies, the best
    balanced diagnostic checkpoint is returned with qualified=False.
    """
    if not isinstance(staged_checkpoints, list) or not staged_checkpoints:
        raise RuntimeError("RANKER_DUAL_METRIC_CHECKPOINTS_REQUIRED")
    anchor = pairwise_metrics(
        rows, logistic_logits,
        round_trip_cost_bps=round_trip_cost_bps,
        minimum_return_gap_pct=minimum_return_gap_pct,
        max_pairs_per_timestamp=max_pairs_per_timestamp,
        pair_strategy=pair_strategy,
    )
    if anchor.get("status") != "AVAILABLE":
        raise RuntimeError("RANKER_DUAL_METRIC_LOGISTIC_ANCHOR_UNAVAILABLE")
    anchor_accuracy = float(anchor["pairwise_accuracy_pct"])
    anchor_loss = float(anchor["pairwise_log_loss"])
    candidates = []
    seen = set()
    for checkpoint in staged_checkpoints:
        candidate_index = checkpoint.get("candidate_index")
        iterations = checkpoint.get("iterations")
        scores = checkpoint.get("scores")
        if (not isinstance(candidate_index, int) or candidate_index < 0
                or not isinstance(iterations, int) or iterations < 1
                or (candidate_index, iterations) in seen
                or not isinstance(scores, (list, np.ndarray))
                or len(scores) != len(rows)
                or not np.isfinite(np.asarray(scores, dtype=np.float64)).all()):
            raise RuntimeError("RANKER_DUAL_METRIC_CHECKPOINT_INVALID")
        seen.add((candidate_index, iterations))
        metrics = pairwise_metrics(
            rows, scores,
            round_trip_cost_bps=round_trip_cost_bps,
            minimum_return_gap_pct=minimum_return_gap_pct,
            max_pairs_per_timestamp=max_pairs_per_timestamp,
            pair_strategy=pair_strategy,
        )
        if metrics.get("status") != "AVAILABLE":
            continue
        accuracy_gain = float(metrics["pairwise_accuracy_pct"]) - anchor_accuracy
        log_loss_gain = anchor_loss - float(metrics["pairwise_log_loss"])
        # Normalize both margins to 1% of the corresponding Logistic metric,
        # with small absolute floors to avoid amplifying rounding noise.
        accuracy_scale = max(0.25, abs(anchor_accuracy) * 0.01)
        loss_scale = max(0.001, abs(anchor_loss) * 0.01)
        normalized_accuracy_gain = accuracy_gain / accuracy_scale
        normalized_log_loss_gain = log_loss_gain / loss_scale
        dual_margin = min(normalized_accuracy_gain, normalized_log_loss_gain)
        candidates.append({
            "candidate_index": candidate_index,
            "iterations": iterations,
            "pairwise_accuracy_pct": float(metrics["pairwise_accuracy_pct"]),
            "pairwise_log_loss": float(metrics["pairwise_log_loss"]),
            "accuracy_gain_percentage_points": accuracy_gain,
            "log_loss_reduction": log_loss_gain,
            "normalized_accuracy_gain": normalized_accuracy_gain,
            "normalized_log_loss_gain": normalized_log_loss_gain,
            "minimum_normalized_dual_metric_margin": dual_margin,
            "qualified": accuracy_gain > 0 and log_loss_gain > 0,
        })
    if not candidates:
        raise RuntimeError("RANKER_DUAL_METRIC_NO_AVAILABLE_CHECKPOINTS")
    # Qualified points always outrank diagnostics. Within either class,
    # maximize the weaker normalized margin, then prefer fewer trees.
    candidates.sort(key=lambda item: (
        -int(item["qualified"]),
        -item["minimum_normalized_dual_metric_margin"],
        item["iterations"],
        item["candidate_index"],
    ))
    selected = candidates[0]
    return {
        "schema": "RADARX_BUILD224_PAIRLOGIT_LOGISTIC_ANCHORED_DUAL_METRIC_CHECKPOINT_V1",
        "status": "SELECTED" if selected["qualified"] else "DIAGNOSTIC_ONLY_NO_DUAL_METRIC_CHECKPOINT",
        "source_partition": "PURGED_EARLY_STOP_BLOCK_ONLY",
        "pair_strategy": pair_strategy,
        "round_trip_cost_bps": float(round_trip_cost_bps),
        "minimum_return_gap_pct": float(minimum_return_gap_pct),
        "maximum_pairs_per_timestamp": int(max_pairs_per_timestamp),
        "logistic_anchor": {
            "pairwise_accuracy_pct": anchor_accuracy,
            "pairwise_log_loss": anchor_loss,
            "comparison_pairs": int(anchor["comparison_pairs"]),
        },
        "selected_candidate_index": int(selected["candidate_index"]),
        "selected_iterations": int(selected["iterations"]),
        "selected_metrics": selected,
        "qualified": bool(selected["qualified"]),
        "candidate_count": len(candidates),
        "candidates": candidates,
        "outer_validation_or_holdout_used": False,
    }



def build_dual_metric_confirmation_shortlist(development_selection, max_candidates=3):
    """Keep the strongest development-block checkpoint for each model configuration."""
    if (not isinstance(development_selection, dict)
            or not isinstance(development_selection.get("candidates"), list)
            or not isinstance(max_candidates, int) or max_candidates < 1):
        raise RuntimeError("RANKER_CONFIRMATION_SHORTLIST_INPUT_INVALID")
    best_by_candidate = {}
    for candidate in development_selection["candidates"]:
        index = candidate.get("candidate_index")
        iterations = candidate.get("iterations")
        margin = candidate.get("minimum_normalized_dual_metric_margin")
        if (not isinstance(index, int) or not isinstance(iterations, int)
                or iterations < 1 or not math.isfinite(float(margin))):
            raise RuntimeError("RANKER_CONFIRMATION_SHORTLIST_CANDIDATE_INVALID")
        previous = best_by_candidate.get(index)
        key = (
            int(candidate.get("qualified") is True),
            float(margin),
            -int(iterations),
        )
        if previous is None or key > previous["_selection_key"]:
            best_by_candidate[index] = {**candidate, "_selection_key": key}
    ordered = sorted(
        best_by_candidate.values(),
        key=lambda item: (
            -int(item.get("qualified") is True),
            -float(item["minimum_normalized_dual_metric_margin"]),
            int(item["iterations"]),
            int(item["candidate_index"]),
        ),
    )
    qualifying = [item for item in ordered if item.get("qualified") is True]
    selected_pool = qualifying if qualifying else ordered
    shortlist = selected_pool[:max_candidates]
    return [
        {key: value for key, value in item.items() if key != "_selection_key"}
        for item in shortlist
    ]


def select_confirmed_dual_metric_ranker_checkpoint(
    development_selection, confirmation_rows, confirmation_logistic_logits,
    confirmation_checkpoint_scores, *,
    round_trip_cost_bps=30,
    minimum_return_gap_pct=RANKER_MINIMUM_RETURN_GAP_PCT,
    max_pairs_per_timestamp=RANKER_MAX_PAIRS_PER_TIMESTAMP,
    pair_strategy=RANKER_PAIR_STRATEGY,
):
    """Select a ranker only when the same checkpoint beats Logistic in two disjoint train-only blocks."""
    if (not isinstance(confirmation_checkpoint_scores, list)
            or not confirmation_checkpoint_scores
            or len(confirmation_rows) != len(confirmation_logistic_logits)):
        raise RuntimeError("RANKER_CONFIRMATION_EVIDENCE_INVALID")
    shortlist = build_dual_metric_confirmation_shortlist(
        development_selection, max_candidates=3
    )
    if not shortlist:
        raise RuntimeError("RANKER_CONFIRMATION_SHORTLIST_EMPTY")
    supplied = {}
    for item in confirmation_checkpoint_scores:
        key = (item.get("candidate_index"), item.get("iterations"))
        scores = item.get("scores")
        if (key in supplied or not isinstance(key[0], int)
                or not isinstance(key[1], int) or key[1] < 1
                or not isinstance(scores, (list, np.ndarray))
                or len(scores) != len(confirmation_rows)
                or not np.isfinite(np.asarray(scores, dtype=np.float64)).all()):
            raise RuntimeError("RANKER_CONFIRMATION_SCORE_VECTOR_INVALID")
        supplied[key] = np.asarray(scores, dtype=np.float64)
    anchor = pairwise_metrics(
        confirmation_rows, confirmation_logistic_logits,
        round_trip_cost_bps=round_trip_cost_bps,
        minimum_return_gap_pct=minimum_return_gap_pct,
        max_pairs_per_timestamp=max_pairs_per_timestamp,
        pair_strategy=pair_strategy,
    )
    if anchor.get("status") != "AVAILABLE":
        raise RuntimeError("RANKER_CONFIRMATION_LOGISTIC_ANCHOR_UNAVAILABLE")
    anchor_accuracy = float(anchor["pairwise_accuracy_pct"])
    anchor_loss = float(anchor["pairwise_log_loss"])
    candidates = []
    for dev in shortlist:
        candidate_index = int(dev["candidate_index"])
        iterations = int(dev["iterations"])
        key = (candidate_index, iterations)
        if key not in supplied:
            raise RuntimeError("RANKER_CONFIRMATION_SCORE_MISSING:"+
                               f"{candidate_index}:{iterations}")
        metrics = pairwise_metrics(
            confirmation_rows, supplied[key],
            round_trip_cost_bps=round_trip_cost_bps,
            minimum_return_gap_pct=minimum_return_gap_pct,
            max_pairs_per_timestamp=max_pairs_per_timestamp,
            pair_strategy=pair_strategy,
        )
        if metrics.get("status") != "AVAILABLE":
            continue
        accuracy_gain = float(metrics["pairwise_accuracy_pct"]) - anchor_accuracy
        log_loss_gain = anchor_loss - float(metrics["pairwise_log_loss"])
        accuracy_scale = max(0.25, abs(anchor_accuracy) * 0.01)
        loss_scale = max(0.001, abs(anchor_loss) * 0.01)
        normalized_accuracy_gain = accuracy_gain / accuracy_scale
        normalized_log_loss_gain = log_loss_gain / loss_scale
        confirmation_margin = min(normalized_accuracy_gain, normalized_log_loss_gain)
        development_margin = float(dev["minimum_normalized_dual_metric_margin"])
        dual_margin = min(development_margin, confirmation_margin)
        confirmation_qualified = accuracy_gain > 0 and log_loss_gain > 0
        candidates.append({
            "candidate_index": candidate_index,
            "iterations": iterations,
            "development_pairwise_accuracy_pct": float(dev["pairwise_accuracy_pct"]),
            "development_pairwise_log_loss": float(dev["pairwise_log_loss"]),
            "development_accuracy_gain_percentage_points":
                float(dev["accuracy_gain_percentage_points"]),
            "development_log_loss_reduction": float(dev["log_loss_reduction"]),
            "development_qualified": bool(dev["qualified"]),
            "confirmation_pairwise_accuracy_pct":
                float(metrics["pairwise_accuracy_pct"]),
            "confirmation_pairwise_log_loss": float(metrics["pairwise_log_loss"]),
            "confirmation_accuracy_gain_percentage_points": accuracy_gain,
            "confirmation_log_loss_reduction": log_loss_gain,
            "confirmation_normalized_accuracy_gain": normalized_accuracy_gain,
            "confirmation_normalized_log_loss_gain": normalized_log_loss_gain,
            "confirmation_minimum_normalized_dual_metric_margin": confirmation_margin,
            "minimum_normalized_dual_metric_margin": dual_margin,
            "confirmation_qualified": confirmation_qualified,
            "qualified": bool(dev["qualified"]) and confirmation_qualified,
        })
    if not candidates:
        raise RuntimeError("RANKER_CONFIRMATION_CANDIDATES_UNAVAILABLE")
    candidates.sort(key=lambda item: (
        -int(item["qualified"]),
        -item["minimum_normalized_dual_metric_margin"],
        item["iterations"],
        item["candidate_index"],
    ))
    selected = candidates[0]
    qualified = bool(selected["qualified"])
    return {
        "schema": "RADARX_BUILD224_PAIRLOGIT_DUAL_BLOCK_LOGISTIC_CONFIRMATION_V1",
        "status": "SELECTED" if qualified else
            "DIAGNOSTIC_ONLY_NO_DUAL_BLOCK_CONFIRMATION",
        "source_partition": "PURGED_CHECKPOINT_DEVELOPMENT_AND_CONFIRMATION_BLOCKS_ONLY",
        "pair_strategy": pair_strategy,
        "round_trip_cost_bps": float(round_trip_cost_bps),
        "minimum_return_gap_pct": float(minimum_return_gap_pct),
        "maximum_pairs_per_timestamp": int(max_pairs_per_timestamp),
        "development_selection": {
            "source_partition": development_selection.get("source_partition"),
            "logistic_anchor": development_selection.get("logistic_anchor"),
            "qualified": bool(development_selection.get("qualified")),
            "selected_candidate_index": development_selection.get("selected_candidate_index"),
            "selected_iterations": development_selection.get("selected_iterations"),
            "selected_metrics": development_selection.get("selected_metrics"),
            "candidate_count": development_selection.get("candidate_count"),
        },
        "confirmation_logistic_anchor": {
            "pairwise_accuracy_pct": anchor_accuracy,
            "pairwise_log_loss": anchor_loss,
            "comparison_pairs": int(anchor["comparison_pairs"]),
        },
        "confirmation_candidate_count": len(candidates),
        "selected_candidate_index": int(selected["candidate_index"]),
        "selected_iterations": int(selected["iterations"]),
        "selected_metrics": {
            "pairwise_accuracy_pct": selected["confirmation_pairwise_accuracy_pct"],
            "pairwise_log_loss": selected["confirmation_pairwise_log_loss"],
            "accuracy_gain_percentage_points":
                selected["confirmation_accuracy_gain_percentage_points"],
            "log_loss_reduction": selected["confirmation_log_loss_reduction"],
            "minimum_normalized_dual_metric_margin":
                selected["minimum_normalized_dual_metric_margin"],
            "qualified": qualified,
        },
        "qualified": qualified,
        "candidates": candidates,
        "outer_validation_or_holdout_used": False,
    }


def fit_catboost_ranker(train_rows, valid_rows, *, max_iterations=300,
                        depth=6, learning_rate=0.035, l2_leaf_reg=5,
                        early_stopping_rounds=50,
                        positive_return_candidate_grid=None,
                        pair_strategy=RANKER_PAIR_STRATEGY,
                        minimum_return_gap_pct=RANKER_MINIMUM_RETURN_GAP_PCT,
                        max_pairs_per_timestamp=RANKER_MAX_PAIRS_PER_TIMESTAMP):
    """Fit PairLogit and select a Logistic-anchored dual-metric checkpoint on purged early-stop rows."""
    if (not isinstance(max_iterations, int) or max_iterations < 2
            or not isinstance(depth, int) or depth < 2
            or not isinstance(early_stopping_rounds, int) or early_stopping_rounds < 1
            or not math.isfinite(float(learning_rate)) or learning_rate <= 0
            or not math.isfinite(float(l2_leaf_reg)) or l2_leaf_reg < 0):
        raise RuntimeError("CATBOOST_RANKER_TRAINING_CONFIGURATION_INVALID")
    (
        fit_rows, development_rows, confirmation_rows, selection_rows, purged_rows
    ) = split_ranker_training_stages(train_rows)
    if max(int(row["resolved_at"]) for row in train_rows) >= min(
        int(row["at"]) for row in valid_rows
    ):
        raise RuntimeError("RANKER_TRAINING_OUTER_VALIDATION_MATURITY_FAILURE")

    X, _ = xy(fit_rows)
    D, development_y = xy(development_rows)
    C, confirmation_y = xy(confirmation_rows)
    S, selection_y = xy(selection_rows)
    V, validation_y = xy(valid_rows)

    fit_group_ids, fit_pairs = build_return_rank_pairs(
        fit_rows, round_trip_cost_bps=30,
        minimum_return_gap_pct=minimum_return_gap_pct,
        max_pairs_per_timestamp=max_pairs_per_timestamp,
        pair_strategy=pair_strategy,
    )
    development_group_ids, development_pairs = build_return_rank_pairs(
        development_rows, round_trip_cost_bps=30,
        minimum_return_gap_pct=minimum_return_gap_pct,
        max_pairs_per_timestamp=max_pairs_per_timestamp,
        pair_strategy=pair_strategy,
    )
    confirmation_group_ids, confirmation_pairs = build_return_rank_pairs(
        confirmation_rows, round_trip_cost_bps=30,
        minimum_return_gap_pct=minimum_return_gap_pct,
        max_pairs_per_timestamp=max_pairs_per_timestamp,
        pair_strategy=pair_strategy,
    )
    if (len(fit_pairs) < 20 or len(development_pairs) < 20
            or len(confirmation_pairs) < 20):
        raise RuntimeError(
            "CATBOOST_RANKER_DUAL_BLOCK_PAIR_SUPPORT_INSUFFICIENT:"
            f"{len(fit_pairs)}:{len(development_pairs)}:{len(confirmation_pairs)}"
        )
    fit_labels = np.asarray([
        float(row["realized_return_pct"]) - 30.0 / 100.0
        for row in fit_rows
    ], dtype=np.float32)
    fit_pool = Pool(data=X, label=fit_labels, group_id=fit_group_ids, pairs=fit_pairs)

    # The Logistic anchor is fitted/tuned exclusively inside the fit block.
    # It is scored twice: first on checkpoint development, then on a later,
    # separately purged confirmation block that was not used to screen stages.
    development_logistic_y, _, development_logistic_scores, development_logistic_tuning = (
        tune_logistic_inside_training_partition(fit_rows, development_rows)
    )
    confirmation_logistic_y, _, confirmation_logistic_scores, confirmation_logistic_tuning = (
        tune_logistic_inside_training_partition(fit_rows, confirmation_rows)
    )
    if (not np.array_equal(development_logistic_y, np.asarray([
            int(row["target"]) for row in development_rows
        ], dtype=np.int8))
            or not np.array_equal(confirmation_logistic_y, np.asarray([
                int(row["target"]) for row in confirmation_rows
            ], dtype=np.int8))):
        raise RuntimeError("RANKER_DUAL_BLOCK_LOGISTIC_LABEL_ALIGNMENT_FAILURE")

    # Six fixed model settings are screened on the earlier development block.
    # The best per-setting checkpoint is then evaluated exactly once on the
    # later confirmation block; this block is distinct from policy selection.
    model_candidates = [
        {"depth": max(2, depth - 2), "learning_rate": learning_rate,
         "l2_leaf_reg": max(1.0, 2.0 * l2_leaf_reg)},
        {"depth": max(2, depth - 1), "learning_rate": learning_rate,
         "l2_leaf_reg": max(1.0, 2.0 * l2_leaf_reg)},
        {"depth": depth, "learning_rate": learning_rate,
         "l2_leaf_reg": max(0.1, l2_leaf_reg)},
        {"depth": max(2, depth - 2), "learning_rate": learning_rate * 0.5,
         "l2_leaf_reg": max(2.0, 3.0 * l2_leaf_reg)},
        {"depth": max(2, depth - 1), "learning_rate": learning_rate * 0.5,
         "l2_leaf_reg": max(2.0, 3.0 * l2_leaf_reg)},
        {"depth": depth, "learning_rate": learning_rate * 1.4,
         "l2_leaf_reg": max(2.0, 2.0 * l2_leaf_reg)},
    ]
    eval_period = max(1, min(10, max_iterations // 20))
    staged_checkpoints = []
    fitted_models = {}
    progress(
        f"PAIRLOGIT_DUAL_BLOCK_FIT_BEGIN fit_rows={len(fit_rows)} "
        f"fit_pairs={len(fit_pairs)} development_rows={len(development_rows)} "
        f"development_pairs={len(development_pairs)} "
        f"confirmation_rows={len(confirmation_rows)} "
        f"confirmation_pairs={len(confirmation_pairs)} "
        f"candidates={len(model_candidates)} eval_period={eval_period}"
    )
    for candidate_index, candidate in enumerate(model_candidates):
        candidate_model = CatBoostRanker(
            iterations=max_iterations,
            depth=candidate["depth"],
            learning_rate=candidate["learning_rate"],
            loss_function="PairLogit",
            eval_metric="PairLogit",
            l2_leaf_reg=candidate["l2_leaf_reg"],
            random_seed=SEED + candidate_index * 101,
            verbose=False,
            allow_writing_files=False,
            thread_count=max(1, min(4, os.cpu_count() or 1)),
        )
        progress(
            f"PAIRLOGIT_DUAL_BLOCK_CANDIDATE_BEGIN index={candidate_index} "
            f"depth={candidate['depth']} lr={candidate['learning_rate']} "
            f"l2={candidate['l2_leaf_reg']}"
        )
        candidate_model.fit(fit_pool, verbose=False)
        fitted_models[candidate_index] = candidate_model
        staged_count = 0
        for stage_index, score_vector in enumerate(
            candidate_model.staged_predict(D, eval_period=eval_period)
        ):
            iterations = min((stage_index + 1) * eval_period, candidate_model.tree_count_)
            staged_checkpoints.append({
                "candidate_index": candidate_index,
                "iterations": int(iterations),
                "scores": np.clip(
                    np.asarray(score_vector, dtype=np.float64), -30.0, 30.0
                ),
            })
            staged_count += 1
        if staged_count == 0:
            raise RuntimeError("RANKER_DUAL_BLOCK_STAGED_PREDICTIONS_EMPTY")
        progress(
            f"PAIRLOGIT_DUAL_BLOCK_CANDIDATE_DONE index={candidate_index} "
            f"tree_count={candidate_model.tree_count_} staged={staged_count}"
        )

    development_selection = select_dual_metric_ranker_checkpoint(
        development_rows, staged_checkpoints, development_logistic_scores,
        round_trip_cost_bps=30,
        minimum_return_gap_pct=minimum_return_gap_pct,
        max_pairs_per_timestamp=max_pairs_per_timestamp,
        pair_strategy=pair_strategy,
    )
    confirmation_shortlist = build_dual_metric_confirmation_shortlist(
        development_selection,max_candidates=3
    )
    confirmation_checkpoint_scores = []
    for candidate in confirmation_shortlist:
        candidate_index = int(candidate["candidate_index"])
        iterations = int(candidate["iterations"])
        scores = np.clip(
            np.asarray(
                fitted_models[candidate_index].predict(C, ntree_end=iterations),
                dtype=np.float64,
            ),
            -30.0, 30.0,
        )
        confirmation_checkpoint_scores.append({
            "candidate_index": candidate_index,
            "iterations": iterations,
            "scores": scores,
        })
    checkpoint_selection = select_confirmed_dual_metric_ranker_checkpoint(
        development_selection,confirmation_rows,confirmation_logistic_scores,
        confirmation_checkpoint_scores,
        round_trip_cost_bps=30,
        minimum_return_gap_pct=minimum_return_gap_pct,
        max_pairs_per_timestamp=max_pairs_per_timestamp,
        pair_strategy=pair_strategy,
    )
    selected_candidate_index = int(checkpoint_selection["selected_candidate_index"])
    selected_iterations = int(checkpoint_selection["selected_iterations"])
    model = fitted_models[selected_candidate_index]
    progress(
        f"PAIRLOGIT_DUAL_BLOCK_SELECTED candidate={selected_candidate_index} "
        f"iterations={selected_iterations} qualified={checkpoint_selection['qualified']} "
        f"margin={checkpoint_selection['selected_metrics']['minimum_normalized_dual_metric_margin']:.6f}"
    )
    selection_scores = np.clip(
        np.asarray(model.predict(S, ntree_end=selected_iterations), dtype=np.float64), -30.0, 30.0
    )
    validation_scores = np.clip(
        np.asarray(model.predict(V, ntree_end=selected_iterations), dtype=np.float64), -30.0, 30.0
    )

    # Independently tune the Logistic comparator within the ranker's fit
    # block. The policy-selection block is used only to score this frozen model;
    # it never selects Logistic hyperparameters.
    (
        logistic_selection_y, _, logistic_selection_scores,
        selection_logistic_tuning
    ) = tune_logistic_inside_training_partition(fit_rows, selection_rows)
    if not np.array_equal(selection_y, logistic_selection_y):
        raise RuntimeError("CATBOOST_RANKER_SELECTION_LABEL_ALIGNMENT_FAILURE")
    if max(int(row["resolved_at"]) for row in selection_rows) >= min(
        int(row["at"]) for row in valid_rows
    ):
        raise RuntimeError("CATBOOST_RANKER_SELECTION_LABEL_MATURITY_FAILURE")

    # Independent absolute-return gate: the target is realized return above
    # round-trip cost, not the original +3%-before--2% event label. Its model,
    # hyperparameter search, and final fit use only this ranker's fit block.
    profitability_fit_rows = positive_net_return_target_rows(
        fit_rows, round_trip_cost_bps=30, require_two_classes=True
    )
    profitability_selection_rows = positive_net_return_target_rows(
        selection_rows, round_trip_cost_bps=30, require_two_classes=False
    )
    profitability_validation_rows = positive_net_return_target_rows(
        valid_rows, round_trip_cost_bps=30, require_two_classes=False
    )
    (
        profitability_selection_y, profitability_selection_logistic_probabilities, _,
        profitability_logistic_tuning
    ) = tune_logistic_inside_training_partition(
        profitability_fit_rows, profitability_selection_rows
    )
    (
        profitability_validation_y, profitability_validation_logistic_probabilities, _
    ) = fit_full_project_logistic(
        profitability_fit_rows,
        profitability_validation_rows,
        profitability_logistic_tuning["selected_configuration"]
    )
    (
        profitability_catboost_selection_y,
        profitability_selection_catboost_probabilities,
        profitability_catboost_tuning
    ) = tune_catboost_positive_return_inside_training_partition(
        profitability_fit_rows, profitability_selection_rows,
        candidate_grid=positive_return_candidate_grid
    )
    (
        profitability_catboost_validation_y,
        profitability_validation_catboost_probabilities,
        _
    ) = fit_catboost_positive_return_model(
        profitability_fit_rows,
        profitability_validation_rows,
        profitability_catboost_tuning["selected_configuration"]
    )
    expected_selection_profitability_y = np.asarray([
        int(float(row["realized_return_pct"]) > 0.30) for row in selection_rows
    ], dtype=np.int8)
    expected_validation_profitability_y = np.asarray([
        int(float(row["realized_return_pct"]) > 0.30) for row in valid_rows
    ], dtype=np.int8)
    if (not np.array_equal(profitability_selection_y, expected_selection_profitability_y)
            or not np.array_equal(profitability_validation_y, expected_validation_profitability_y)
            or not np.array_equal(profitability_catboost_selection_y,
                                  expected_selection_profitability_y)
            or not np.array_equal(profitability_catboost_validation_y,
                                  expected_validation_profitability_y)):
        raise RuntimeError("POSITIVE_NET_RETURN_LABEL_ALIGNMENT_FAILURE")
    probability_arrays = (
        profitability_selection_logistic_probabilities,
        profitability_validation_logistic_probabilities,
        profitability_selection_catboost_probabilities,
        profitability_validation_catboost_probabilities,
    )
    if any(
        not np.isfinite(values).all() or (values < 0).any() or (values > 1).any()
        for values in probability_arrays
    ):
        raise RuntimeError("POSITIVE_NET_RETURN_PROBABILITY_INVALID")

    fit_positive_vs_non_positive_pairs = sum(
        1 for high, low in fit_pairs
        if (float(fit_rows[high]["realized_return_pct"]) - 0.30 > 0
            and float(fit_rows[low]["realized_return_pct"]) - 0.30 <= 0)
    )
    fit_positive_vs_positive_pairs = sum(
        1 for high, low in fit_pairs
        if (float(fit_rows[high]["realized_return_pct"]) - 0.30 > 0
            and float(fit_rows[low]["realized_return_pct"]) - 0.30 > 0)
    )
    development_positive_vs_non_positive_pairs = sum(
        1 for high, low in development_pairs
        if (float(development_rows[high]["realized_return_pct"]) - 0.30 > 0
            and float(development_rows[low]["realized_return_pct"]) - 0.30 <= 0)
    )
    development_positive_vs_positive_pairs = sum(
        1 for high, low in development_pairs
        if (float(development_rows[high]["realized_return_pct"]) - 0.30 > 0
            and float(development_rows[low]["realized_return_pct"]) - 0.30 > 0)
    )
    confirmation_positive_vs_non_positive_pairs = sum(
        1 for high, low in confirmation_pairs
        if (float(confirmation_rows[high]["realized_return_pct"]) - 0.30 > 0
            and float(confirmation_rows[low]["realized_return_pct"]) - 0.30 <= 0)
    )
    confirmation_positive_vs_positive_pairs = sum(
        1 for high, low in confirmation_pairs
        if (float(confirmation_rows[high]["realized_return_pct"]) - 0.30 > 0
            and float(confirmation_rows[low]["realized_return_pct"]) - 0.30 > 0)
    )
    if pair_strategy == "PROFITABILITY_TOPK_V2" and (
        fit_positive_vs_non_positive_pairs <= 0
        or development_positive_vs_non_positive_pairs <= 0
        or confirmation_positive_vs_non_positive_pairs <= 0
    ):
        raise RuntimeError("CATBOOST_RANKER_PROFITABILITY_BOUNDARY_PAIR_SUPPORT_MISSING")

    metadata = {
        "training_pairs": len(fit_pairs),
        "training_decision_groups": len(set(fit_group_ids)),
        "training_positive_vs_non_positive_pairs": fit_positive_vs_non_positive_pairs,
        "training_positive_vs_positive_pairs": fit_positive_vs_positive_pairs,
        "checkpoint_development_pairs": len(development_pairs),
        "checkpoint_development_positive_vs_non_positive_pairs":
            development_positive_vs_non_positive_pairs,
        "checkpoint_development_positive_vs_positive_pairs":
            development_positive_vs_positive_pairs,
        "checkpoint_development_decision_groups": len(set(development_group_ids)),
        "checkpoint_confirmation_pairs": len(confirmation_pairs),
        "checkpoint_confirmation_positive_vs_non_positive_pairs":
            confirmation_positive_vs_non_positive_pairs,
        "checkpoint_confirmation_positive_vs_positive_pairs":
            confirmation_positive_vs_positive_pairs,
        "checkpoint_confirmation_decision_groups": len(set(confirmation_group_ids)),
        # Compatibility aliases identify only the earlier development block.
        "early_stop_pairs": len(development_pairs),
        "early_stop_positive_vs_non_positive_pairs":
            development_positive_vs_non_positive_pairs,
        "early_stop_positive_vs_positive_pairs":
            development_positive_vs_positive_pairs,
        "early_stop_decision_groups": len(set(development_group_ids)),
        "fit_rows": len(fit_rows),
        "checkpoint_development_rows": len(development_rows),
        "checkpoint_confirmation_rows": len(confirmation_rows),
        "early_stop_rows": len(development_rows),
        "policy_selection_rows": len(selection_rows),
        "purged_rows": len(purged_rows),
        "full_fold_training_rows": len(train_rows),
        "fit_end_at": max(int(row["at"]) for row in fit_rows),
        "checkpoint_development_start_at": min(int(row["at"]) for row in development_rows),
        "checkpoint_confirmation_start_at": min(int(row["at"]) for row in confirmation_rows),
        "policy_selection_start_at": min(int(row["at"]) for row in selection_rows),
        "maximum_fit_label_resolved_at": max(int(row["resolved_at"]) for row in fit_rows),
        "maximum_checkpoint_development_label_resolved_at": max(
            int(row["resolved_at"]) for row in development_rows
        ),
        "maximum_checkpoint_confirmation_label_resolved_at": max(
            int(row["resolved_at"]) for row in confirmation_rows
        ),
        "maximum_selection_label_resolved_at": max(
            int(row["resolved_at"]) for row in selection_rows
        ),
        "outer_validation_start_at": min(int(row["at"]) for row in valid_rows),
        "checkpoint_selection_policy": (
            "DUAL_METRIC_DEVELOPMENT_SCREEN_THEN_INDEPENDENT_CHRONOLOGICAL_CONFIRMATION_V1"
        ),
        "model_candidate_grid_policy": (
            "SIX_FIXED_DEPTH_LEARNING_RATE_AND_L2_CONFIGURATIONS_TRAINING_BLOCK_ONLY_V2"
        ),
        "model_candidate_grid_count": len(model_candidates),
        "checkpoint_evaluation_partition":
            "PURGED_CHECKPOINT_DEVELOPMENT_AND_CONFIRMATION_BLOCKS_ONLY",
        "checkpoint_shortlist_max_candidates": 3,
        "checkpoint_eval_period": int(eval_period),
        "checkpoint_selection": checkpoint_selection,
        "early_stopping_rounds": early_stopping_rounds,
        "selected_iterations": int(selected_iterations),
        "best_iteration": int(selected_iterations - 1),
        "selected_model_candidate_index": int(selected_candidate_index),
        "selected_model_configuration": model_candidates[selected_candidate_index],
        "model_candidate_grid": model_candidates,
        "dual_metric_checkpoint_qualified": bool(checkpoint_selection["qualified"]),
        "best_early_stop_pairlogit": float(
            checkpoint_selection["selected_metrics"]["pairwise_log_loss"]
        ),
        "early_stop_logistic_tuning": development_logistic_tuning,
        "checkpoint_development_logistic_tuning": development_logistic_tuning,
        "checkpoint_confirmation_logistic_tuning": confirmation_logistic_tuning,
        "selection_logistic_tuning": selection_logistic_tuning,
        "positive_net_return_classifier": {
            "schema": "RADARX_BUILD224_POSITIVE_NET_RETURN_PROBABILITY_GATE_V3",
            "target": "REALIZED_RETURN_PCT_GT_30_BPS",
            "target_cost_boundary_pct": 0.30,
            "round_trip_cost_bps": 30,
            "execution_gate_model": "NESTED_PURGED_CATBOOST_CLASSIFIER",
            "logistic_reference_model": "NESTED_PURGED_PROJECT_LOGISTIC",
            "training_rows": len(profitability_fit_rows),
            "training_positive": int(sum(row["target"] for row in profitability_fit_rows)),
            "training_negative": int(len(profitability_fit_rows) -
                                     sum(row["target"] for row in profitability_fit_rows)),
            "selection_rows": len(profitability_selection_rows),
            "selection_positive": int(sum(row["target"] for row in profitability_selection_rows)),
            "selection_negative": int(len(profitability_selection_rows) -
                                      sum(row["target"] for row in profitability_selection_rows)),
            "validation_rows": len(profitability_validation_rows),
            "logistic_reference_nested_tuning": profitability_logistic_tuning,
            "catboost_nested_tuning": profitability_catboost_tuning,
            "validation_rows_used_for_hyperparameter_selection": False,
            "selection_probabilities_source": "FINAL_FIT_ON_RANKER_FIT_BLOCK_ONLY",
            "validation_probabilities_source": "SAME_FIT_BLOCK_AND_FROZEN_CONFIGURATION",
        },
        "objective": "PairLogit",
        "pair_strategy": pair_strategy,
        "pair_sampling_policy": (
            "BALANCED_POSITIVE_VS_NON_POSITIVE_AND_POSITIVE_RETURN_ORDER_V2"
            if pair_strategy == "PROFITABILITY_TOPK_V2"
            else "RETURN_EXTREMES_V1"
        ),
        "round_trip_cost_bps": 30,
        "minimum_return_gap_pct": minimum_return_gap_pct,
        "maximum_pairs_per_timestamp": max_pairs_per_timestamp,
        "maximum_iterations": max_iterations,
        "depth": depth,
        "learning_rate": learning_rate,
        "l2_leaf_reg": l2_leaf_reg,
    }
    return (
        validation_y, validation_scores, metadata,
        selection_rows, selection_scores, logistic_selection_scores,
        profitability_selection_catboost_probabilities,
        profitability_validation_catboost_probabilities,
        profitability_selection_logistic_probabilities,
        profitability_validation_logistic_probabilities
    )

def fit_catboost_positive_return_model(train_rows, score_rows, config):
    """Fit the nonlinear positive-net-return head on training rows only."""
    X, y = xy(train_rows)
    V, vy = xy(score_rows, require_two_classes=False)
    model = CatBoostClassifier(
        iterations=int(config["iterations"]),
        depth=int(config["depth"]),
        learning_rate=float(config["learning_rate"]),
        loss_function="Logloss",
        eval_metric="Logloss",
        l2_leaf_reg=float(config["l2_leaf_reg"]),
        random_seed=SEED,
        verbose=False,
        allow_writing_files=False,
        thread_count=1,
        random_strength=1.0,
        bootstrap_type="Bayesian",
        allow_const_label=False,
    )
    model.fit(X, y, verbose=False)
    probabilities = np.clip(
        np.asarray(model.predict_proba(V)[:, 1], dtype=np.float64),
        1e-6, 1 - 1e-6
    )
    if not np.isfinite(probabilities).all():
        raise RuntimeError("CATBOOST_POSITIVE_RETURN_PROBABILITY_NON_FINITE")
    return vy, probabilities, {
        "iterations": int(config["iterations"]),
        "depth": int(config["depth"]),
        "learning_rate": float(config["learning_rate"]),
        "l2_leaf_reg": float(config["l2_leaf_reg"]),
        "training_rows": len(train_rows),
        "training_positive": int(y.sum()),
        "training_negative": int(len(y) - int(y.sum())),
        "class_weighting": "NONE_UNWEIGHTED_LOGLOSS",
        "feature_count": int(X.shape[1]),
        "tree_count": int(model.tree_count_),
    }


def tune_catboost_positive_return_inside_training_partition(
    training_rows, score_rows, *, candidate_grid=None
):
    """Nested purged temporal tuning for nonlinear positive-net-return probabilities."""
    grid = list(POSITIVE_RETURN_CATBOOST_GRID if candidate_grid is None else candidate_grid)
    if (not grid or any(not isinstance(item, dict) or
        set(("iterations", "depth", "learning_rate", "l2_leaf_reg"))-set(item)
        for item in grid)):
        raise RuntimeError("POSITIVE_RETURN_CATBOOST_TUNING_GRID_INVALID")
    inner_folds = build_project_logistic_folds(training_rows)
    tuning_folds = inner_folds[:LOGISTIC_FOLD_POLICY["hyperparameter_selection_folds"]]
    reports = []
    progress(
        f"POSITIVE_RETURN_CATBOOST_TUNE_BEGIN train_rows={len(training_rows)} "
        f"score_rows={len(score_rows)} candidates={len(grid)}"
    )
    for candidate_index, config in enumerate(grid, 1):
        fold_results = []
        progress(
            f"POSITIVE_RETURN_CATBOOST_CANDIDATE_BEGIN "
            f"index={candidate_index}/{len(grid)} "
            f"depth={config['depth']} iterations={config['iterations']} "
            f"lr={config['learning_rate']} l2={config['l2_leaf_reg']}"
        )
        for inner_fold in tuning_folds:
            labels, probabilities, fit = fit_catboost_positive_return_model(
                inner_fold["train"], inner_fold["validation"], config
            )
            fold_results.append({
                "fold": inner_fold["fold"],
                "training_rows": len(inner_fold["train"]),
                "validation_rows": len(inner_fold["validation"]),
                "metrics": metrics(labels, probabilities),
                "fit": fit,
            })
        reports.append({
            "candidate_index": candidate_index,
            **{key: config[key] for key in (
                "iterations", "depth", "learning_rate", "l2_leaf_reg"
            )},
            "mean_fold_brier": float(np.mean([
                item["metrics"]["brier"] for item in fold_results
            ])),
            "sd_fold_brier": float(np.std([
                item["metrics"]["brier"] for item in fold_results
            ])),
            "mean_fold_log_loss": float(np.mean([
                item["metrics"]["log_loss"] for item in fold_results
            ])),
            "folds": fold_results,
        })
        progress(
            f"POSITIVE_RETURN_CATBOOST_CANDIDATE_DONE index={candidate_index} "
            f"mean_brier={reports[-1]['mean_fold_brier']:.8f}"
        )
    reports.sort(key=lambda item: (
        item["mean_fold_brier"], item["mean_fold_log_loss"],
        -item["depth"], item["iterations"], item["candidate_index"]
    ))
    selected = reports[0]
    selected_config = {
        key: selected[key] for key in (
            "iterations", "depth", "learning_rate", "l2_leaf_reg"
        )
    }
    progress(f"POSITIVE_RETURN_CATBOOST_SELECTED config={selected_config}")
    labels, probabilities, fit = fit_catboost_positive_return_model(
        training_rows, score_rows, selected_config
    )
    progress(
        f"POSITIVE_RETURN_CATBOOST_TUNE_DONE train_rows={len(training_rows)} "
        f"score_rows={len(score_rows)}"
    )
    return labels, probabilities, {
        "schema": "RADARX_NESTED_CATBOOST_POSITIVE_RETURN_TUNING_V1",
        "status": "COMPLETE",
        "training_partition_only": True,
        "fold_count": len(inner_folds),
        "hyperparameter_selection_folds": len(tuning_folds),
        "purge_ms": DAY_MS,
        "selection_metric": "LOWEST_MEAN_FOLD_RAW_BRIER_WITH_LOG_LOSS_TIE_BREAK",
        "selected_configuration": selected_config,
        "candidate_results": [{
            key: item[key] for key in (
                "candidate_index", "iterations", "depth", "learning_rate",
                "l2_leaf_reg", "mean_fold_brier", "sd_fold_brier",
                "mean_fold_log_loss"
            )
        } for item in reports],
        "selected_candidate_fold_reports": selected["folds"],
        "final_fit": fit,
        "final_fit_rows": len(training_rows),
        "scored_rows": len(score_rows),
        "score_rows_used_for_hyperparameter_selection": False,
    }


def fit_full_project_logistic(train_rows, score_rows, config):
    """Refit selected official Logistic config on all outer-training rows."""
    X, y = xy(train_rows)
    V, vy = xy(score_rows, require_two_classes=False)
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

def tune_logistic_inside_training_partition(training_rows, score_rows):
    """Nested purged Logistic selection; score_rows are never seen during tuning."""
    inner_folds = build_project_logistic_folds(training_rows)
    tuning_folds = inner_folds[:LOGISTIC_FOLD_POLICY["hyperparameter_selection_folds"]]
    candidate_reports = []
    progress(f"LOGISTIC_TUNE_BEGIN train_rows={len(training_rows)} score_rows={len(score_rows)} candidates={len(LOGISTIC_GRID)}")
    for candidate_index, config in enumerate(LOGISTIC_GRID, 1):
        progress(f"LOGISTIC_TUNE_CANDIDATE_BEGIN index={candidate_index}/{len(LOGISTIC_GRID)} l2={config['l2']} lr={config['learning_rate']}")
        fold_results = []
        for inner_fold in tuning_folds:
            y, probabilities, _, fit = fit_project_logistic(
                inner_fold["train"], inner_fold["validation"], config
            )
            fold_results.append({
                "fold": inner_fold["fold"],
                "training_rows": len(inner_fold["train"]),
                "validation_rows": len(inner_fold["validation"]),
                "metrics": metrics(y, probabilities),
                "fit": fit,
            })
        candidate_reports.append({
            "candidate_index": candidate_index,
            "l2": float(config["l2"]),
            "learning_rate": float(config["learning_rate"]),
            "mean_fold_brier": float(np.mean([
                result["metrics"]["brier"] for result in fold_results
            ])),
            "sd_fold_brier": float(np.std([
                result["metrics"]["brier"] for result in fold_results
            ])),
            "mean_fold_log_loss": float(np.mean([
                result["metrics"]["log_loss"] for result in fold_results
            ])),
            "folds": fold_results,
        })
        progress(f"LOGISTIC_TUNE_CANDIDATE_DONE index={candidate_index} mean_brier={candidate_reports[-1]['mean_fold_brier']:.8f}")
    candidate_reports.sort(key=lambda item: (
        item["mean_fold_brier"], item["mean_fold_log_loss"],
        -item["l2"], item["learning_rate"], item["candidate_index"]
    ))
    selected = candidate_reports[0]
    selected_config = {
        "l2": selected["l2"],
        "learning_rate": selected["learning_rate"],
        "candidate_index": selected["candidate_index"],
    }
    # Refit only on this evaluated fold's training partition. Its outer
    # validation rows are supplied solely to the final predict call.
    progress(f"LOGISTIC_TUNE_SELECTED config={selected_config}")
    score_labels, score_probabilities, score_rank_logits = fit_full_project_logistic(
        training_rows, score_rows, selected_config
    )
    progress(f"LOGISTIC_TUNE_DONE train_rows={len(training_rows)} score_rows={len(score_rows)}")
    return score_labels, score_probabilities, score_rank_logits, {
        "schema": "RADARX_NESTED_FOLD_TRAIN_ONLY_LOGISTIC_SELECTION_V1",
        "status": "COMPLETE",
        "training_partition_only": True,
        "fold_count": len(inner_folds),
        "hyperparameter_selection_folds": len(tuning_folds),
        "purge_ms": DAY_MS,
        "selection_metric": "LOWEST_MEAN_FOLD_RAW_BRIER_WITH_LOG_LOSS_TIE_BREAK",
        "selected_configuration": selected_config,
        "candidate_results": [{
            key: item[key] for key in (
                "candidate_index", "l2", "learning_rate",
                "mean_fold_brier", "sd_fold_brier", "mean_fold_log_loss"
            )
        } for item in candidate_reports],
        "selected_candidate_fold_reports": selected["folds"],
        "final_fit_rows": len(training_rows),
        "scored_validation_rows": len(score_rows),
        "validation_used_for_hyperparameter_selection": False,
    }


def map_ranker_scores_with_frozen_threshold(rank_scores, frozen_threshold):
    """Preserve PairLogit's ordering when the selector emits its no-floor sentinel."""
    values = np.asarray(rank_scores, dtype=np.float64)
    threshold = float(frozen_threshold)
    if values.ndim != 1 or values.size == 0 or not np.isfinite(values).all():
        raise RuntimeError("RANKER_EXECUTION_SCORE_VECTOR_INVALID")
    if not math.isfinite(threshold):
        raise RuntimeError("RANKER_EXECUTION_THRESHOLD_NON_FINITE")
    # Ranker predictions are bounded to [-30, 30]. The selector uses -1e9
    # when the train-only selection block has no additional usable score
    # floor after applying the independent profitability eligibility mask.
    # In that case, do not subtract the sentinel: shift every score above
    # zero while preserving all within-bucket ranking differences. The
    # evaluator applies the identical frozen profitability gate afterwards.
    if threshold <= -1e8:
        mapped = values + 31.0
        policy = "PROFITABILITY_GATE_ONLY_NO_ADDITIONAL_RANK_SCORE_FLOOR"
    else:
        mapped = np.clip(values - threshold, -60.0, 60.0)
        policy = "SUBTRACT_FROZEN_TRAIN_ONLY_RANK_SCORE_THRESHOLD"
    if not np.isfinite(mapped).all():
        raise RuntimeError("RANKER_EXECUTION_SCORE_MAPPING_NON_FINITE")
    if values.size > 1:
        order = np.argsort(values, kind="stable")
        mapped_order = mapped[order]
        if np.any(np.diff(mapped_order) < 0):
            raise RuntimeError("RANKER_EXECUTION_SCORE_ORDER_NOT_PRESERVED")
    return mapped, policy

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--source-sha", required=True)
    args = parser.parse_args()
    if len(args.source_sha) != 40:
        raise RuntimeError("SOURCE_COMMIT_SHA_INVALID")
    progress("COHORT_VERIFICATION_BEGIN")
    rows, digest, raw_digest = load_rows(Path(args.input))
    progress(f"COHORT_VERIFIED rows={len(rows)} digest={digest}")
    train, partition = split_outer(rows)
    folds = build_project_logistic_folds(train)
    progress(f"PARTITION_READY train_rows={len(train)} inner_folds={len(folds)}")

    fold_reports = []
    all_y = []
    all_logistic = []
    all_catboost = []
    all_validation_rows = []
    all_logistic_pair_scores = []
    all_ranker_pair_scores = []
    all_ranker_execution_scores = []
    all_positive_net_return_probabilities = []
    all_positive_net_return_logistic_probabilities = []
    all_positive_net_return_probability_thresholds = []
    for fold in folds[:3]:
        validation_rows = fold["validation"]
        progress(f"OUTER_INNER_FOLD_BEGIN fold={fold['fold']} train_rows={len(fold['train'])} validation_rows={len(validation_rows)}")

        # This fold's Logistic hyperparameters are selected only inside this
        # fold's training rows, never on the fold being compared.
        logistic_y, logistic_probabilities, logistic_rank_logits, logistic_tuning = (
            tune_logistic_inside_training_partition(fold["train"], validation_rows)
        )
        progress(f"OUTER_INNER_FOLD_LOGISTIC_DONE fold={fold['fold']}")
        y, classifier_probabilities = fit_catboost(fold["train"], validation_rows)
        progress(f"OUTER_INNER_FOLD_CLASSIFIER_DONE fold={fold['fold']}")
        (
            rank_y, rank_scores, ranker_training,
            policy_selection_rows, policy_selection_scores,
            policy_selection_logistic_scores,
            policy_selection_profitability_catboost_probabilities,
            validation_profitability_catboost_probabilities,
            policy_selection_profitability_logistic_probabilities,
            validation_profitability_logistic_probabilities
        ) = fit_catboost_ranker(
            fold["train"], validation_rows
        )
        progress(f"OUTER_INNER_FOLD_RANKER_DONE fold={fold['fold']}")
        output_path = Path(args.output)
        output_path.parent.mkdir(parents=True, exist_ok=True)
        selection_input_path = output_path.with_name(
            output_path.stem + f".fold{fold['fold']}.policy-selection-input.json"
        )
        selection_output_path = output_path.with_name(
            output_path.stem + f".fold{fold['fold']}.policy-selection.json"
        )
        selection_input_path.write_text(json.dumps({
            "schema": "RADARX_BUILD224_RANKER_TRAIN_ONLY_POLICY_SELECTION_V3",
            "fold": fold["fold"],
            "rows": policy_selection_rows,
            "ranker_scores": [float(value) for value in policy_selection_scores],
            "logistic_scores": [float(value) for value in policy_selection_logistic_scores],
            "positive_net_return_probabilities": [
                float(value) for value in policy_selection_profitability_catboost_probabilities
            ],
            "logistic_positive_net_return_probabilities": [
                float(value) for value in policy_selection_profitability_logistic_probabilities
            ],
            "profitability_probability_threshold_grid": PROFITABILITY_GATE_THRESHOLD_GRID,
            "minimum_eligible_decision_groups": MIN_PROFITABILITY_ELIGIBLE_DECISION_GROUPS,
        }, separators=(",", ":")))
        selector = Path(__file__).with_name("select_fold_entry_threshold.mjs")
        try:
            subprocess.run(
                ["node", str(selector), str(selection_input_path), str(selection_output_path)],
                check=True, capture_output=True, text=True, timeout=300
            )
        except subprocess.CalledProcessError as exc:
            detail = (exc.stderr or exc.stdout or str(exc)).strip()
            raise RuntimeError(
                f"RANKER_TRAIN_ONLY_POLICY_SELECTION_FAILED_FOLD_{fold['fold']}:" + detail
            ) from exc
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError(
                f"RANKER_TRAIN_ONLY_POLICY_SELECTION_TIMEOUT_FOLD_{fold['fold']}"
            ) from exc
        policy_selection = json.loads(selection_output_path.read_text())
        selection_input_path.unlink(missing_ok=True)
        selection_output_path.unlink(missing_ok=True)
        fold_profitability_gate_threshold = float(
            policy_selection["profitability_gate"]["minimum_probability"]
        )
        if (not math.isfinite(fold_profitability_gate_threshold)
                or not 0.0 <= fold_profitability_gate_threshold <= 1.0):
            raise RuntimeError("TRAIN_ONLY_PROFITABILITY_GATE_THRESHOLD_INVALID")
        frozen_entry_threshold = float(policy_selection["threshold"])
        if not math.isfinite(frozen_entry_threshold):
            raise RuntimeError("RANKER_ENTRY_THRESHOLD_NON_FINITE")
        # Fold-specific train-only cutoff is frozen before the held-out fold.
        # Subtracting it preserves within-bucket rank order while enabling a
        # strict positive-floor abstention mask in the OOF executor.
        execution_rank_scores, execution_score_mapping_policy = (
            map_ranker_scores_with_frozen_threshold(
                rank_scores, frozen_entry_threshold
            )
        )
        expected_y = np.asarray(
            [int(row["target"]) for row in validation_rows], dtype=np.int8
        )
        if (not np.array_equal(logistic_y, expected_y)
                or not np.array_equal(y, expected_y)
                or not np.array_equal(rank_y, expected_y)):
            raise RuntimeError("CATBOOST_LABEL_ALIGNMENT_FAILURE")

        logistic_pair = pairwise_metrics(validation_rows, logistic_rank_logits)
        classifier_pair = pairwise_metrics(
            validation_rows,
            np.log(np.clip(classifier_probabilities, 1e-9, 1 - 1e-9) /
                   np.clip(1 - classifier_probabilities, 1e-9, 1))
        )
        ranker_pair = pairwise_metrics(validation_rows, rank_scores)
        logistic_metrics = metrics(logistic_y, logistic_probabilities)
        classifier_metrics = metrics(y, classifier_probabilities)
        classifier_gates = {
            "brier_better": classifier_metrics["brier"] < logistic_metrics["brier"],
            "log_loss_better": classifier_metrics["log_loss"] < logistic_metrics["log_loss"],
            "pairwise_accuracy_better": (
                classifier_pair["status"] == "AVAILABLE"
                and logistic_pair["status"] == "AVAILABLE"
                and classifier_pair["pairwise_accuracy_pct"] > logistic_pair["pairwise_accuracy_pct"]
            ),
            "pairwise_log_loss_better": (
                classifier_pair["status"] == "AVAILABLE"
                and logistic_pair["status"] == "AVAILABLE"
                and classifier_pair["pairwise_log_loss"] < logistic_pair["pairwise_log_loss"]
            ),
        }
        ranker_gates = {
            "pairwise_accuracy_better": (
                ranker_pair["status"] == "AVAILABLE"
                and logistic_pair["status"] == "AVAILABLE"
                and ranker_pair["pairwise_accuracy_pct"] > logistic_pair["pairwise_accuracy_pct"]
            ),
            "pairwise_log_loss_better": (
                ranker_pair["status"] == "AVAILABLE"
                and logistic_pair["status"] == "AVAILABLE"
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
            "logistic": logistic_metrics,
            "logistic_nested_tuning": logistic_tuning,
            "catboost_classifier": classifier_metrics,
            "logistic_pairwise": logistic_pair,
            "catboost_classifier_pairwise": classifier_pair,
            "catboost_ranker_pairwise": ranker_pair,
            "catboost_ranker_training": ranker_training,
            "ranker_train_only_policy_selection": {
                "schema": policy_selection["schema"],
                "execution_score_mapping_policy": execution_score_mapping_policy,
                "status": policy_selection["status"],
                "source_partition": policy_selection["source_partition"],
                "threshold": frozen_entry_threshold,
                "percentile": policy_selection["percentile"],
                "selected_trade_count": policy_selection["selected_trade_count"],
                "selection_metrics": policy_selection["selection_metrics"],
                "matched_logistic_metrics": policy_selection["matched_logistic_metrics"],
                "selection_gates": policy_selection["selection_gates"],
                "selection_passed": policy_selection["selection_passed"],
                "profitability_gate": policy_selection.get("profitability_gate"),
                "profitability_probability_threshold": fold_profitability_gate_threshold,
            },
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
        all_logistic.extend(logistic_probabilities.tolist())
        all_catboost.extend(classifier_probabilities.tolist())
        all_validation_rows.extend(validation_rows)
        all_logistic_pair_scores.extend(logistic_rank_logits.tolist())
        all_ranker_pair_scores.extend(rank_scores.tolist())
        all_ranker_execution_scores.extend(execution_rank_scores.tolist())
        all_positive_net_return_probabilities.extend(
            validation_profitability_catboost_probabilities.tolist()
        )
        all_positive_net_return_logistic_probabilities.extend(
            validation_profitability_logistic_probabilities.tolist()
        )
        all_positive_net_return_probability_thresholds.extend(
            [fold_profitability_gate_threshold] * len(validation_rows)
        )
        progress(f"OUTER_INNER_FOLD_COMPLETE fold={fold['fold']}")

    progress("ALL_INNER_FOLDS_COMPLETE")
    # OOF windows are kept in strict chronology and retain complete decision groups.
    ordered = sorted(
        zip(all_validation_rows, all_logistic, all_logistic_pair_scores,
            all_ranker_pair_scores, all_ranker_execution_scores,
            all_positive_net_return_probabilities,
            all_positive_net_return_logistic_probabilities,
            all_positive_net_return_probability_thresholds),
        key=lambda item: (
            int(item[0]["at"]), str(item[0].get("symbol", "")), str(item[0].get("id", ""))
        )
    )
    oof_rows = [item[0] for item in ordered]
    oof_logistic_probabilities = [float(item[1]) for item in ordered]
    oof_logistic_scores = [float(item[2]) for item in ordered]
    oof_ranker_pair_scores = [float(item[3]) for item in ordered]
    oof_ranker_execution_scores = [float(item[4]) for item in ordered]
    oof_positive_net_return_probabilities = [float(item[5]) for item in ordered]
    oof_positive_net_return_logistic_probabilities = [float(item[6]) for item in ordered]
    oof_positive_net_return_probability_thresholds = [float(item[7]) for item in ordered]

    # Run the exact project-native paper simulator and paired moving-block
    # bootstrap on the chronologically ordered walk-forward OOF windows only.
    # No outer-validation or holdout row values enter this evaluator.
    execution_fields = (
        "id", "symbol", "at", "resolved_at", "target", "outcome",
        "execution_return_contract", "realized_return_pct", "first_touch",
        "max_adverse_excursion_pct", "max_adverse_excursion_at",
        "max_favorable_excursion_pct", "max_favorable_excursion_at",
    )
    oof_execution_rows = []
    for index, row in enumerate(oof_rows):
        missing = [key for key in execution_fields if key not in row or row[key] is None]
        if missing:
            raise RuntimeError(
                "INNER_OOF_EXECUTION_EVIDENCE_MISSING:"
                f"{index}:{','.join(missing)}"
            )
        oof_execution_rows.append({key: row[key] for key in execution_fields})
    output_path = Path(args.output)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    execution_input_path = output_path.with_suffix(".inner-oof-input.json")
    execution_output_path = output_path.with_suffix(".inner-oof-execution.json")
    execution_input = {
        "schema": "RADARX_BUILD224_INNER_OOF_EXECUTION_INPUT_V3",
        "cohort_sha256": digest,
        "fold_ids": [item["fold"] for item in fold_reports],
        "rows": oof_execution_rows,
        "logistic_probabilities": oof_logistic_probabilities,
        "logistic_rank_scores": oof_logistic_scores,
        "pairlogit_ranker_scores": oof_ranker_execution_scores,
        "positive_net_return_probabilities": oof_positive_net_return_probabilities,
        "positive_net_return_logistic_probabilities": oof_positive_net_return_logistic_probabilities,
        "positive_net_return_probability_thresholds": oof_positive_net_return_probability_thresholds,
    }
    execution_input_path.write_text(json.dumps(execution_input, separators=(",", ":")) + "\n")
    evaluator = Path(__file__).with_name("evaluate_inner_oof.mjs")
    try:
        subprocess.run(
            ["node", str(evaluator), str(execution_input_path), str(execution_output_path)],
            check=True, capture_output=True, text=True, timeout=900
        )
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or exc.stdout or str(exc)).strip()
        raise RuntimeError("INNER_OOF_PAPER_EXECUTION_EVALUATION_FAILED:" + detail) from exc
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("INNER_OOF_PAPER_EXECUTION_EVALUATION_TIMEOUT") from exc
    inner_oof_execution = json.loads(execution_output_path.read_text())
    execution_input_path.unlink(missing_ok=True)
    execution_output_path.unlink(missing_ok=True)

    # The outer-validation partition was already opened once in an earlier
    # exploratory diagnostic. It is not reused; the final holdout remains locked.
    outer_validation_once = {
        "evaluated": False,
        "reason": "OUTER_VALIDATION_PREVIOUSLY_CONSUMED_IN_DIAGNOSTIC_RUN_AND_NOT_REUSED",
        "holdout_opened": False,
        "holdout_scored": False,
        "promotion_allowed": False,
    }

    report = {
        "schema": "RADARX_BUILD224_CATBOOST_PAIRLOGIT_POSITIVE_RETURN_GATE_INNER_ONLY_V8",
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
        "comparator_id": "PROJECT_TEMPORAL_LOGISTIC_FULL_BATCH_GD_NESTED_IN_EACH_OUTER_TRAIN_FOLD",
        "profitability_gate_policy": {
            "schema": "RADARX_BUILD224_POSITIVE_NET_RETURN_PROBABILITY_GATE_V3",
            "model": "CATBOOST_CLASSIFIER_LOGLOSS_NESTED_PURGED_ON_RANKER_FIT_STAGE",
            "logistic_reference": "PROJECT_LOGISTIC_FULL_BATCH_GD_NESTED_ON_RANKER_FIT_STAGE",
            "target": "REALIZED_RETURN_PCT_GT_30_BPS",
            "round_trip_cost_bps": 30,
            "threshold_selection_method": "TRAIN_ONLY_PREDECLARED_GRID_WITH_MINIMUM_ELIGIBLE_DECISION_GROUP_SUPPORT",
            "threshold_grid": PROFITABILITY_GATE_THRESHOLD_GRID,
            "minimum_eligible_decision_groups": MIN_PROFITABILITY_ELIGIBLE_DECISION_GROUPS,
            "classifier_tuning_grid": POSITIVE_RETURN_CATBOOST_GRID,
            "classifier_tuning_nested_purged_cv": True,
            "threshold_selected_on_oof": False,
            "fold_specific_thresholds_frozen_before_oof": True,
            "shared_eligibility_applied_to_ranker_and_both_logistic_controls": True,
            "additional_control": "POSITIVE_NET_RETURN_LOGISTIC_PROBABILITY_RANKING_MATCHED",
        },
        "logistic_policy": {
            **LOGISTIC_FOLD_POLICY,
            "candidate_grid": LOGISTIC_GRID,
            "nested_selection_for_each_evaluated_fold": True,
            "validation_used_for_hyperparameter_selection": False,
        },
        "ranker_policy": {
            "model": "CATBOOST_RANKER_PAIRLOGIT",
            "objective": "PairLogit",
            "pair_strategy": RANKER_PAIR_STRATEGY,
            "pair_sampling_policy": "BALANCED_POSITIVE_VS_NON_POSITIVE_AND_POSITIVE_RETURN_ORDER_V2",
            "pair_source": "TRAINING_PARTITION_ONLY",
            "round_trip_cost_bps": 30,
            "minimum_return_gap_pct": RANKER_MINIMUM_RETURN_GAP_PCT,
            "maximum_pairs_per_timestamp": RANKER_MAX_PAIRS_PER_TIMESTAMP,
            "parameters": {
                "maximum_iterations": 700, "depth": 6, "learning_rate": 0.035,
                "l2_leaf_reg": 5, "early_stopping_rounds": 50,
                "early_stop_calibration_fraction": 0.20,
                "purge_ms": DAY_MS, "random_seed": SEED,
            },
        },
        "inner_fold_count": len(fold_reports),
        "inner_folds": fold_reports,
        "inner_oof": {
            "logistic": metrics(all_y, all_logistic),
            "catboost_classifier": metrics(all_y, all_catboost),
        },
        "inner_oof_pairwise": {
            "logistic": pairwise_metrics(oof_rows, oof_logistic_scores),
            "catboost_pairlogit_ranker": pairwise_metrics(oof_rows, oof_ranker_pair_scores),
            "out_of_fold_rows": len(oof_rows),
            "chronologically_sorted": True,
            "complete_decision_groups_preserved": True,
        },
        "inner_oof_execution": inner_oof_execution,
        "outer_validation_once": outer_validation_once,
        "decision": {
            "catboost_predictive_candidate": all(
                item["ranker_pairwise_gates_passed"] for item in fold_reports
            ),
            "all_three_folds_ranker_pass_pairwise_accuracy_and_log_loss": all(
                item["ranker_gates"]["pairwise_accuracy_better"] == "PASS"
                and item["ranker_gates"]["pairwise_log_loss_better"] == "PASS"
                for item in fold_reports
            ),
            "classifier_all_three_folds_pass_all_diagnostic_metrics": all(
                item["classifier_all_four_diagnostic_gates_passed"] for item in fold_reports
            ),
            "all_three_folds_train_only_entry_policy_gates_passed": all(
                item["ranker_train_only_policy_selection"]["selection_passed"]
                for item in fold_reports
            ),
            "inner_oof_profitability_gate_passed": inner_oof_execution.get("profitability_gate_passed") is True,
            "paired_bootstrap_completed": inner_oof_execution.get("bootstrap_status") == "AVAILABLE",
            "trading_profitability_proven": False,
            "promotion_allowed": False,
        },
        "notes": [
            "The cohort digest is recomputed by the project's canonical Node.js SHA contract; raw-file SHA is reported separately.",
            "For each evaluated fold, all eight Logistic configurations are selected only by three purged expanding folds inside that fold's training rows; the evaluated validation rows never select Logistic hyperparameters.",
            "The final Logistic model is refit only on that fold's full training partition before scoring its validation block.",
            "The CatBoost classifier remains a probability diagnostic; the primary pairwise challenger is a CatBoost Ranker trained with PairLogit.",
            "Ranker training pairs use PROFITABILITY_TOPK_V2: net-positive rows outrank non-positive rows, then profitable rows are ordered by net return; up to 16 balanced pairs per 15-minute group after 30 bps costs.",
            "Ranker tree count is selected by PairLogit early stopping on the latest 20% of each fold's training chronology, with a full UTC-day purge and resolved-label maturity check.",
            "The independent nonlinear positive-net-return CatBoost classifier is tuned by purged temporal CV inside each ranker fit block; each fold selects its strictest probability cutoff from a predeclared grid that preserves at least 20 eligible 15-minute decision groups using the disjoint train-only policy-selection block, then freezes it before OOF. A nested project Logistic head is retained as a classifier reference."
            "The three non-overlapping validation windows are evaluated with the project-native event-driven paper simulator at 30 bps, Top-1 per 15-minute group, and 1,000 paired three-day moving-block bootstrap repetitions.",
            "Both Logistic controls use the exact same positive-net-return eligibility mask as PairLogit: the original-target Logistic ranker and the standalone positive-net-return Logistic probability ranker. Each is matched to the PairLogit selected count in every 15-minute decision bucket.",
            "The PairLogit challenger must show positive paired PnL improvement over both Logistic controls; an advantage over only the ungated baseline is not sufficient.",
            "The paired PnL bootstrap is computed only from inner walk-forward OOF rows; it does not refit parameters, select thresholds or Top-K, and it never reads outer validation or holdout.",
            "Inner OOF profitability gates are reported separately from production promotion; outer validation was consumed in an earlier diagnostic and final holdout remains locked.",
            "The untouched 20% holdout partition was not read, scored, tuned or used.",
            "Outer validation was already opened once in an earlier exploratory diagnostic and is deliberately not reused.",
            "This report does not claim profitable execution. Matched paper PnL bootstrap, at least 55% win rate, positive net PnL, and maximum 8% drawdown remain mandatory.",
        ],
    }
    Path(args.output).parent.mkdir(parents=True, exist_ok=True)
    Path(args.output).write_text(json.dumps(report, indent=2) + "\n")
    print("CATBOOST_PARITY_DETAIL=" + json.dumps({
        "status": report["status"],
        "dataset_sha256": report["integrity"]["dataset_sha256"],
        "folds": [{
            "fold": item["fold"],
            "logistic": item["logistic"],
            "logistic_configuration": item["logistic_nested_tuning"]["selected_configuration"],
            "catboost_classifier": item["catboost_classifier"],
            "logistic_pairwise": item["logistic_pairwise"],
            "catboost_classifier_pairwise": item["catboost_classifier_pairwise"],
            "catboost_ranker_pairwise": item["catboost_ranker_pairwise"],
            "catboost_ranker_training": item["catboost_ranker_training"],
            "ranker_gates": item["ranker_gates"],
        } for item in fold_reports],
        "inner_oof_pairwise": report["inner_oof_pairwise"],
        "inner_oof_execution": report["inner_oof_execution"],
        "outer_validation_once": report["outer_validation_once"],
        "decision": report["decision"],
    }, separators=(",", ":")))
    print(json.dumps({
        "status": report["status"],
        "inner_folds": len(fold_reports),
        "all_three_ranker_folds_pass": report["decision"]["catboost_predictive_candidate"],
        "out_of_fold_rows": len(oof_rows),
        "report": args.output,
    }))


if __name__ == "__main__":
    main()
