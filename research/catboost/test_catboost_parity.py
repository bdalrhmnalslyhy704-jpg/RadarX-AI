import unittest

import numpy as np
from catboost import CatBoostRanker, Pool

from train_catboost_parity import (
    DAY_MS,
    split_outer,
    build_project_logistic_folds,
    tune_logistic_inside_training_partition,
    fit_project_logistic,
    build_return_rank_pairs,
    split_ranker_training_stages,
    fit_catboost_ranker,
    positive_net_return_target_rows,
    map_ranker_scores_with_frozen_threshold,
    pairwise_metrics,
    select_dual_metric_ranker_checkpoint,
)

def synthetic_rows(days=80, rows_per_day=10):
    rows = []
    for day in range(days):
        for slot in range(rows_per_day):
            at = day * DAY_MS + slot * 60_000
            target = slot % 2
            base = (slot - 4.5) * 0.2 + day * 0.001
            sequence = [
                [base + step * 0.001 + channel * 0.0001 for channel in range(29)]
                for step in range(24)
            ]
            rows.append({
                "id": f"R{day}_{slot}",
                "symbol": f"T{slot:02d}USDT",
                "at": at,
                "resolved_at": at + 4 * 60 * 60_000,
                "target": target,
                "outcome": "UP" if target else "DOWN",
                "realized_return_pct": float(slot - 4.5) * 1.25 + day * 0.01,
                "temporal_sequence": sequence,
            })
    return rows

class CatBoostParityContractTests(unittest.TestCase):
    def test_outer_split_materializes_only_training_values(self):
        rows = synthetic_rows(days=80, rows_per_day=10)
        train_rows, partition = split_outer(rows)
        self.assertEqual(len(train_rows), partition["training_rows"])
        self.assertGreater(partition["validation_rows_counted_from_timestamps_only"], 0)
        self.assertGreater(partition["holdout_rows_counted_from_timestamps_only"], 0)
        self.assertFalse(partition["validation_values_materialized"])
        self.assertFalse(partition["holdout_values_materialized"])
        self.assertLess(
            partition["maximum_training_label_resolved_at"],
            partition["validation_start_at"],
        )

    def test_logistic_configuration_is_nested_inside_each_evaluated_fold_training_partition(self):
        rows = synthetic_rows(days=60, rows_per_day=10)
        training_rows = [row for row in rows if row["at"] < 50 * DAY_MS]
        validation_rows = [row for row in rows if row["at"] >= 50 * DAY_MS]
        labels, probabilities, rank_logits, report = tune_logistic_inside_training_partition(
            training_rows, validation_rows
        )
        self.assertEqual(len(labels), len(validation_rows))
        self.assertEqual(len(probabilities), len(validation_rows))
        self.assertEqual(len(rank_logits), len(validation_rows))
        self.assertEqual(report["status"], "COMPLETE")
        self.assertTrue(report["training_partition_only"])
        self.assertFalse(report["validation_used_for_hyperparameter_selection"])
        self.assertEqual(report["hyperparameter_selection_folds"], 3)
        self.assertEqual(len(report["candidate_results"]), 8)
        self.assertEqual(report["final_fit_rows"], len(training_rows))

    def test_project_folds_are_five_non_overlapping_forward_blocks_with_purge(self):
        rows = synthetic_rows()
        folds = build_project_logistic_folds(rows)
        self.assertEqual(len(folds), 5)
        validation_sets = []
        for fold in folds:
            train_ids = {r["id"] for r in fold["train"]}
            validation_ids = {r["id"] for r in fold["validation"]}
            self.assertFalse(train_ids & validation_ids)
            self.assertLess(
                fold["maximum_training_label_resolved_at"],
                fold["validation_start_at"],
            )
            self.assertGreaterEqual(
                fold["validation_start_at"]
                - fold["training_period"]["end_at"],
                DAY_MS,
            )
            validation_sets.append(validation_ids)
        for left, right in zip(validation_sets, validation_sets[1:]):
            self.assertFalse(left & right)

    def test_logistic_port_returns_finite_probabilities_and_reference_logits(self):
        rows = synthetic_rows(days=45, rows_per_day=10)
        folds = build_project_logistic_folds(rows)
        y, probabilities, rank_logits, fit = fit_project_logistic(
            folds[0]["train"], folds[0]["validation"],
            {"l2": 0.1, "learning_rate": 0.01},
        )
        self.assertEqual(len(y), len(folds[0]["validation"]))
        self.assertEqual(len(probabilities), len(y))
        self.assertEqual(len(rank_logits), len(y))
        self.assertTrue(all(0 < float(p) < 1 for p in probabilities))
        self.assertTrue(all(abs(float(v)) <= 30 for v in rank_logits))
        self.assertEqual(fit["solver"], "FULL_BATCH_GRADIENT_DESCENT")

    def test_pair_builder_matches_return_extremes_policy(self):
        rows = [
            {
                "id": f"R{i:02d}",
                "symbol": f"T{i:02d}USDT",
                "at": 0,
                "realized_return_pct": float(i - 10),
            }
            for i in range(20)
        ]
        group_ids, pairs = build_return_rank_pairs(
            rows, max_pairs_per_timestamp=4,
            pair_strategy="RETURN_EXTREMES_V1",
        )
        self.assertEqual(len(set(group_ids)), 1)
        self.assertEqual(len(pairs), 4)
        for high, low in pairs:
            self.assertGreater(rows[high]["realized_return_pct"], rows[low]["realized_return_pct"])
            self.assertGreaterEqual(
                rows[high]["realized_return_pct"] - rows[low]["realized_return_pct"],
                0.50,
            )

    def test_profitability_topk_pairs_prioritize_positive_boundary_then_positive_order(self):
        rows = [
            {
                "id": f"R{i:02d}",
                "symbol": f"T{i:02d}USDT",
                "at": 0,
                "realized_return_pct": float(i - 10) * 0.40,
            }
            for i in range(24)
        ]
        group_ids, pairs = build_return_rank_pairs(
            rows, round_trip_cost_bps=30,
            minimum_return_gap_pct=0.50,
            max_pairs_per_timestamp=16,
            pair_strategy="PROFITABILITY_TOPK_V2",
        )
        self.assertEqual(len(set(group_ids)), 1)
        self.assertEqual(len(pairs), 16)
        boundary = []
        positive_order = []
        for high, low in pairs:
            high_net = rows[high]["realized_return_pct"] - 0.30
            low_net = rows[low]["realized_return_pct"] - 0.30
            self.assertGreaterEqual(high_net - low_net, 0.50)
            self.assertGreater(high_net, 0)
            if low_net <= 0:
                boundary.append((high, low))
            else:
                positive_order.append((high, low))
        self.assertGreater(len(boundary), 0)
        self.assertGreater(len(positive_order), 0)
        self.assertLessEqual(len(boundary), 8)
        self.assertLessEqual(len(positive_order), 8)
        self.assertEqual(len({(high, low) for high, low in pairs}), len(pairs))

    def test_profitability_topk_rejects_unknown_pair_strategy(self):
        rows = [
            {
                "id": f"R{i:02d}",
                "symbol": f"T{i:02d}USDT",
                "at": 0,
                "realized_return_pct": float(i - 10),
            }
            for i in range(20)
        ]
        with self.assertRaisesRegex(RuntimeError, "RANKER_PAIR_POLICY_INVALID"):
            build_return_rank_pairs(rows, pair_strategy="UNDECLARED_POLICY")

    def test_dual_metric_checkpoint_must_improve_accuracy_and_log_loss_over_logistic(self):
        rows = synthetic_rows(days=3, rows_per_day=10)
        logistic_logits = [-float(row["realized_return_pct"]) for row in rows]
        profitable_logits = [float(row["realized_return_pct"]) for row in rows]
        weak_logits = [0.25 * value for value in logistic_logits]
        selection = select_dual_metric_ranker_checkpoint(
            rows,
            [
                {"candidate_index": 0, "iterations": 10, "scores": weak_logits},
                {"candidate_index": 1, "iterations": 20, "scores": profitable_logits},
                {"candidate_index": 1, "iterations": 30, "scores": profitable_logits},
            ],
            logistic_logits,
        )
        self.assertEqual(selection["schema"],
            "RADARX_BUILD224_PAIRLOGIT_LOGISTIC_ANCHORED_DUAL_METRIC_CHECKPOINT_V1")
        self.assertEqual(selection["source_partition"], "PURGED_EARLY_STOP_BLOCK_ONLY")
        self.assertTrue(selection["qualified"])
        self.assertEqual(selection["selected_candidate_index"], 1)
        self.assertEqual(selection["selected_iterations"], 20)
        self.assertGreater(
            selection["selected_metrics"]["accuracy_gain_percentage_points"], 0
        )
        self.assertGreater(selection["selected_metrics"]["log_loss_reduction"], 0)
        self.assertFalse(selection["outer_validation_or_holdout_used"])

    def test_dual_metric_checkpoint_fails_closed_when_no_stage_beats_logistic_on_both_metrics(self):
        rows = synthetic_rows(days=3, rows_per_day=10)
        logistic_logits = [-float(row["realized_return_pct"]) for row in rows]
        selection = select_dual_metric_ranker_checkpoint(
            rows,
            [
                {"candidate_index": 0, "iterations": 10, "scores": logistic_logits},
                {"candidate_index": 0, "iterations": 20,
                 "scores": [0.5 * value for value in logistic_logits]},
            ],
            logistic_logits,
        )
        self.assertFalse(selection["qualified"])
        self.assertEqual(selection["status"],
            "DIAGNOSTIC_ONLY_NO_DUAL_METRIC_CHECKPOINT")
        self.assertGreaterEqual(selection["candidate_count"], 1)

    def test_ranker_fit_early_stop_and_policy_blocks_are_disjoint_and_matured(self):
        rows = synthetic_rows(days=80, rows_per_day=10)
        fit_rows, early_rows, selection_rows, purged_rows = split_ranker_training_stages(rows)
        groups = [{r["id"] for r in part} for part in
                  (fit_rows, early_rows, selection_rows, purged_rows)]
        for i, left in enumerate(groups):
            for right in groups[i + 1:]:
                self.assertFalse(left & right)
        self.assertLess(
            max(r["resolved_at"] for r in fit_rows),
            min(r["at"] for r in early_rows),
        )
        self.assertLess(
            max(r["resolved_at"] for r in early_rows),
            min(r["at"] for r in selection_rows),
        )
        self.assertGreaterEqual(
            min(r["at"] for r in early_rows) - max(r["at"] for r in fit_rows),
            DAY_MS,
        )
        self.assertGreaterEqual(
            min(r["at"] for r in selection_rows) - max(r["at"] for r in early_rows),
            DAY_MS,
        )
        self.assertEqual(len(purged_rows), 20)

    def test_positive_net_return_target_is_strictly_above_round_trip_cost(self):
        rows = [
            {"id": "A", "realized_return_pct": 0.30, "target": 1},
            {"id": "B", "realized_return_pct": 0.3001, "target": 0},
            {"id": "C", "realized_return_pct": -0.50, "target": 1},
            {"id": "D", "realized_return_pct": 1.00, "target": 0},
        ]
        converted = positive_net_return_target_rows(rows, round_trip_cost_bps=30)
        self.assertEqual([row["target"] for row in converted], [0, 1, 0, 1])
        self.assertEqual([row["target"] for row in rows], [1, 0, 1, 0])

    def test_ranker_early_stopping_uses_only_purged_training_rows(self):
        rows = synthetic_rows(days=100, rows_per_day=10)
        train_rows = [row for row in rows if row["at"] < 80 * DAY_MS]
        valid_rows = [row for row in rows if row["at"] >= 90 * DAY_MS]
        (
            labels, scores, metadata, selection_rows, selection_scores, logistic_scores,
            profitability_selection_catboost_probabilities,
            profitability_validation_catboost_probabilities,
            profitability_selection_logistic_probabilities,
            profitability_validation_logistic_probabilities
        ) = (
            fit_catboost_ranker(
                train_rows,
                valid_rows,
                max_iterations=20,
                depth=2,
                learning_rate=0.1,
                l2_leaf_reg=3,
                early_stopping_rounds=5,
                positive_return_candidate_grid=[{
                    "iterations": 30, "depth": 2,
                    "learning_rate": 0.1, "l2_leaf_reg": 3
                }],
            )
        )
        self.assertEqual(len(labels), len(valid_rows))
        self.assertEqual(len(scores), len(valid_rows))
        self.assertTrue(np.isfinite(scores).all())
        self.assertEqual(len(selection_scores), len(selection_rows))
        self.assertEqual(len(logistic_scores), len(selection_rows))
        self.assertTrue(np.isfinite(selection_scores).all())
        self.assertTrue(np.isfinite(logistic_scores).all())
        for values, expected_count in (
            (profitability_selection_catboost_probabilities, len(selection_rows)),
            (profitability_validation_catboost_probabilities, len(valid_rows)),
            (profitability_selection_logistic_probabilities, len(selection_rows)),
            (profitability_validation_logistic_probabilities, len(valid_rows)),
        ):
            self.assertEqual(len(values), expected_count)
            self.assertTrue(np.isfinite(values).all())
            self.assertTrue(((values >= 0) & (values <= 1)).all())
        self.assertEqual(metadata["pair_strategy"], "PROFITABILITY_TOPK_V2")
        self.assertEqual(metadata["maximum_pairs_per_timestamp"], 16)
        self.assertGreater(metadata["training_positive_vs_non_positive_pairs"], 0)
        self.assertGreater(metadata["training_positive_vs_positive_pairs"], 0)
        self.assertGreater(metadata["early_stop_positive_vs_non_positive_pairs"], 0)
        self.assertGreater(metadata["early_stop_positive_vs_positive_pairs"], 0)
        profit_gate = metadata["positive_net_return_classifier"]
        self.assertEqual(
            profit_gate["schema"],
            "RADARX_BUILD224_POSITIVE_NET_RETURN_PROBABILITY_GATE_V3",
        )
        self.assertEqual(profit_gate["target"], "REALIZED_RETURN_PCT_GT_30_BPS")
        self.assertEqual(
            profit_gate["execution_gate_model"], "NESTED_PURGED_CATBOOST_CLASSIFIER"
        )
        self.assertEqual(profit_gate["catboost_nested_tuning"]["status"], "COMPLETE")
        self.assertTrue(profit_gate["catboost_nested_tuning"]["training_partition_only"])
        self.assertFalse(profit_gate["validation_rows_used_for_hyperparameter_selection"])
        self.assertEqual(
            profit_gate["catboost_nested_tuning"]["final_fit_rows"], metadata["fit_rows"]
        )
        self.assertEqual(len(profit_gate["catboost_nested_tuning"]["candidate_results"]), 1)
        self.assertEqual(
            profit_gate["logistic_reference_nested_tuning"]["status"], "COMPLETE"
        )
        self.assertGreater(metadata["training_pairs"], 20)
        self.assertGreater(metadata["early_stop_pairs"], 20)
        self.assertGreater(metadata["purged_rows"], 0)
        self.assertGreater(metadata["policy_selection_rows"], 50)
        nested = metadata["selection_logistic_tuning"]
        self.assertEqual(nested["status"], "COMPLETE")
        self.assertTrue(nested["training_partition_only"])
        self.assertFalse(nested["validation_used_for_hyperparameter_selection"])
        self.assertEqual(nested["final_fit_rows"], metadata["fit_rows"])
        self.assertEqual(len(nested["candidate_results"]), 8)
        self.assertLess(
            metadata["maximum_fit_label_resolved_at"],
            metadata["early_stop_start_at"],
        )
        self.assertLess(
            metadata["maximum_early_stop_label_resolved_at"],
            metadata["policy_selection_start_at"],
        )
        self.assertLess(
            metadata["maximum_selection_label_resolved_at"],
            metadata["outer_validation_start_at"],
        )
        self.assertLessEqual(metadata["selected_iterations"], 20)
        self.assertEqual(
            metadata["checkpoint_selection_policy"],
            "MAXIMIZE_MINIMUM_NORMALIZED_ACCURACY_AND_LOG_LOSS_GAIN_VS_FOLD_LOGISTIC_V1",
        )
        self.assertEqual(metadata["model_candidate_grid_policy"],
            "SIX_FIXED_DEPTH_LEARNING_RATE_AND_L2_CONFIGURATIONS_TRAINING_BLOCK_ONLY_V2")
        self.assertEqual(metadata["model_candidate_grid_count"],6)
        self.assertEqual(len(metadata["model_candidate_grid"]),6)
        self.assertEqual(
            metadata["checkpoint_evaluation_partition"],
            "PURGED_EARLY_STOP_BLOCK_ONLY",
        )
        self.assertEqual(
            metadata["checkpoint_selection"]["source_partition"],
            "PURGED_EARLY_STOP_BLOCK_ONLY",
        )
        self.assertEqual(
            metadata["selected_iterations"],
            metadata["checkpoint_selection"]["selected_iterations"],
        )

    def test_no_floor_sentinel_preserves_pairlogit_rank_order(self):
        raw = np.asarray([-30.0, -2.0, 0.0, 7.5, 30.0])
        mapped, policy = map_ranker_scores_with_frozen_threshold(
            raw, -1_000_000_000.0
        )
        self.assertEqual(
            policy, "PROFITABILITY_GATE_ONLY_NO_ADDITIONAL_RANK_SCORE_FLOOR"
        )
        self.assertTrue(np.all(mapped > 0.0))
        self.assertTrue(np.all(np.diff(mapped) > 0.0))
        self.assertTrue(np.array_equal(np.argsort(raw), np.argsort(mapped)))
        self.assertEqual(mapped.tolist(), [1.0, 29.0, 31.0, 38.5, 61.0])

    def test_real_frozen_threshold_is_subtracted_without_destroying_order(self):
        raw = np.asarray([-2.0, 0.0, 0.5, 3.0])
        mapped, policy = map_ranker_scores_with_frozen_threshold(raw, 0.5)
        self.assertEqual(
            policy, "SUBTRACT_FROZEN_TRAIN_ONLY_RANK_SCORE_THRESHOLD"
        )
        self.assertEqual(mapped.tolist(), [-2.5, -0.5, 0.0, 2.5])
        self.assertTrue(np.array_equal(np.argsort(raw), np.argsort(mapped)))

    def test_execution_score_mapping_rejects_non_finite_inputs(self):
        with self.assertRaises(RuntimeError):
            map_ranker_scores_with_frozen_threshold([0.0, np.nan], -1e9)
        with self.assertRaises(RuntimeError):
            map_ranker_scores_with_frozen_threshold([0.0, 1.0], np.nan)

    def test_catboost_pairlogit_accepts_official_pair_pool(self):
        rows = [
            {
                "id": f"R{i:02d}",
                "symbol": f"T{i:02d}USDT",
                "at": 0,
                "realized_return_pct": float(i - 10),
            }
            for i in range(20)
        ]
        group_ids, pairs = build_return_rank_pairs(rows)
        X = np.asarray([[float(i), float(i % 3), float(i % 5)] for i in range(20)],
                       dtype=np.float32)
        labels = np.asarray([r["realized_return_pct"] - 0.30 for r in rows],
                            dtype=np.float32)
        pool = Pool(data=X, label=labels, group_id=group_ids, pairs=pairs)
        ranker = CatBoostRanker(
            iterations=12, depth=2, learning_rate=0.1,
            loss_function="PairLogit", eval_metric="PairLogit",
            random_seed=22429, verbose=False,
            allow_writing_files=False, thread_count=1,
        )
        ranker.fit(pool, verbose=False)
        scores = ranker.predict(X)
        self.assertEqual(len(scores), len(rows))
        self.assertTrue(np.isfinite(scores).all())

    def test_pairwise_metrics_match_return_extreme_pairs_after_execution_cost(self):
        rows = [
            {
                "id": f"R{i:02d}",
                "symbol": f"T{i:02d}USDT",
                "at": 0,
                "target": i % 2,
                "realized_return_pct": float(i - 10),
            }
            for i in range(20)
        ]
        # Exact same-time return-extremes policy as the production research
        # comparator: 30 bps cost, >=0.50 pp net-return gap, max four pairs.
        scores = [float(i - 10) for i in range(20)]
        result = pairwise_metrics(rows, scores, round_trip_cost_bps=30,
                                  minimum_return_gap_pct=0.50,
                                  max_pairs_per_timestamp=4,
                                  pair_strategy="RETURN_EXTREMES_V1")
        self.assertEqual(result["status"], "AVAILABLE")
        self.assertEqual(result["comparison_pairs"], 4)
        self.assertEqual(result["pair_strategy"], "RETURN_EXTREMES_V1")
        self.assertEqual(result["pairwise_accuracy_pct"], 100.0)
        self.assertLess(result["pairwise_log_loss"], 0.1)
        self.assertEqual(result["round_trip_cost_bps"], 30)

    def test_pairwise_metrics_uses_profitability_topk_pairs_and_reports_both_pair_duties(self):
        rows = [
            {
                "id": f"R{i:02d}",
                "symbol": f"T{i:02d}USDT",
                "at": 0,
                "target": i % 2,
                "realized_return_pct": float(i - 10) * 0.40,
            }
            for i in range(24)
        ]
        scores = [float(row["realized_return_pct"]) for row in rows]
        result = pairwise_metrics(rows, scores, round_trip_cost_bps=30)
        self.assertEqual(result["status"], "AVAILABLE")
        self.assertEqual(result["pair_strategy"], "PROFITABILITY_TOPK_V2")
        self.assertEqual(result["comparison_pairs"], 16)
        self.assertGreater(result["positive_vs_non_positive_pairs"], 0)
        self.assertGreater(result["positive_vs_positive_pairs"], 0)
        self.assertEqual(result["pairwise_accuracy_pct"], 100.0)
        self.assertLess(result["pairwise_log_loss"], 0.11)

if __name__ == "__main__":
    unittest.main()
