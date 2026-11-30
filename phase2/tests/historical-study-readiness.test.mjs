import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateHistoricalStudyReadiness} from '../core/historical-study-readiness.mjs';

function reportFixture(overrides = {}) {
  const strict = {
    cases_with_strict_gate_audit: 200,
    cases: 200,
    positive_cases: 50,
    negative_cases: 150,
    candidate_detected_cases: 120,
    true_positive_cases: 40,
    false_positive_cases: 80,
    false_negative_cases: 10,
    true_negative_cases: 70,
    candidate_event_precision_pct: 33.33,
    positive_event_recall_pct: 80,
    negative_case_specificity_pct: 46.67,
    negative_case_false_positive_rate_pct: 53.33
  };
  const audit = {
    cases: 200,
    complete_cases: 200,
    positive_cases: 50,
    negative_cases: 150,
    candidate_detected_cases: 120,
    true_positive_cases: 40,
    false_positive_cases: 80,
    false_negative_cases: 10,
    true_negative_cases: 70,
    candidate_event_precision_pct: 33.33,
    positive_event_recall_pct: 80,
    negative_case_specificity_pct: 46.67,
    negative_case_false_positive_rate_pct: 53.33,
    by_cohort: {
      USER_SCREENSHOT_CANDIDATE: {cases: 100},
      CONTROL: {cases: 100}
    },
    strict_candidate_metrics: strict
  };
  return {
    coverage: {
      complete: true,
      expected_case_ids: 200,
      processed_cases: 200,
      complete_replays: 200,
      failed_or_skipped_cases: 0,
      independent_control_anchor_cases: 100,
      independent_control_symbol_count: 24,
      candidate_random_time_anchor_cases: 100,
      candidate_random_time_symbol_count: 24,
      all_symbol_cohorts_random_time_sampled: true,
      control_sampling_dependence: 'MULTIPLE_NON_OVERLAPPING_RANDOM_TIME_WINDOWS_CLUSTERED_BY_SYMBOL',
      candidate_sampling_dependence: 'MULTIPLE_NON_OVERLAPPING_RANDOM_TIME_WINDOWS_CLUSTERED_BY_SYMBOL',
      missing_or_failed_case_ids: []
    },
    candidate_shadow_metrics: audit,
    metrics: {accepted_decisions: 0},
    detector_profile: {live_notification_simulated: false},
    policy: {paper_trading: true, real_order_execution: false},
    ...overrides
  };
}

test('complete random-time replay coverage passes integrity while detector efficacy remains provisional', () => {
  const result = evaluateHistoricalStudyReadiness(reportFixture());
  assert.equal(result.study_integrity.status, 'COMPLETE');
  assert.equal(result.study_integrity.passed, true);
  assert.equal(result.study_integrity.checks.all_expected_replays_complete, true);
  assert.equal(result.study_integrity.checks.candidate_random_time_anchor_minimum_met, true);
  assert.equal(result.study_integrity.checks.independent_control_time_anchor_minimum_met, true);
  assert.equal(result.detector_efficacy.status, 'PROVISIONAL_REVIEW');
  assert.equal(result.execution_scope.accepted_decisions, 0);
  assert.equal(result.execution_scope.real_order_execution, false);
});

test('an incomplete replay cannot pass because it has enough random-time anchors', () => {
  const fixture = reportFixture();
  fixture.coverage.complete = false;
  fixture.coverage.processed_cases = 199;
  fixture.coverage.complete_replays = 199;
  fixture.coverage.failed_or_skipped_cases = 1;
  fixture.coverage.missing_or_failed_case_ids = ['CONTROL:TRXUSDT:WINDOW_1'];
  fixture.candidate_shadow_metrics.complete_cases = 199;
  fixture.candidate_shadow_metrics.cases = 199;
  fixture.candidate_shadow_metrics.strict_candidate_metrics.cases_with_strict_gate_audit = 199;
  fixture.candidate_shadow_metrics.strict_candidate_metrics.cases = 199;

  const result = evaluateHistoricalStudyReadiness(fixture);
  assert.equal(result.study_integrity.passed, false);
  assert.equal(result.study_integrity.status, 'INCOMPLETE');
  assert.equal(result.study_integrity.checks.coverage_flag_complete, false);
  assert.equal(result.study_integrity.checks.no_failed_or_skipped_cases, false);
  assert.equal(result.study_integrity.checks.explicit_empty_gap_list, false);
});

test('specificity is not estimated when the study has no negative cases', () => {
  const fixture = reportFixture();
  fixture.candidate_shadow_metrics.negative_cases = 0;
  fixture.candidate_shadow_metrics.false_positive_cases = 0;
  fixture.candidate_shadow_metrics.true_negative_cases = 0;
  fixture.candidate_shadow_metrics.negative_case_false_positive_rate_pct = null;
  fixture.candidate_shadow_metrics.strict_candidate_metrics.negative_cases = 0;
  fixture.candidate_shadow_metrics.strict_candidate_metrics.false_positive_cases = 0;
  fixture.candidate_shadow_metrics.strict_candidate_metrics.true_negative_cases = 0;
  fixture.candidate_shadow_metrics.strict_candidate_metrics.negative_case_false_positive_rate_pct = null;

  const result = evaluateHistoricalStudyReadiness(fixture);
  assert.equal(result.detector_efficacy.status, 'NOT_EVALUABLE');
  assert.equal(result.detector_efficacy.strict_gate.status, 'NOT_EVALUABLE_NO_NEGATIVE_CASES');
});

test('controls cannot pass readiness if their timestamps were not independently sampled', () => {
  const fixture = reportFixture();
  fixture.coverage.independent_control_anchor_cases = 0;
  const result = evaluateHistoricalStudyReadiness(fixture);
  assert.equal(result.study_integrity.checks.control_case_minimum_met, true);
  assert.equal(result.study_integrity.checks.independent_control_time_anchor_minimum_met, false);
  assert.equal(result.study_integrity.passed, false);
});

test('candidate symbols must also have independently sampled time anchors', () => {
  const fixture = reportFixture();
  fixture.coverage.candidate_random_time_anchor_cases = 0;
  const result = evaluateHistoricalStudyReadiness(fixture);
  assert.equal(result.study_integrity.checks.candidate_case_minimum_met, true);
  assert.equal(result.study_integrity.checks.candidate_random_time_anchor_minimum_met, false);
  assert.equal(result.study_integrity.passed, false);
});

test('unique control symbol diversity is a separate mandatory gate from repeated time windows', () => {
  const fixture = reportFixture();
  fixture.coverage.independent_control_anchor_cases = 120;
  fixture.coverage.independent_control_symbol_count = 12;
  const result = evaluateHistoricalStudyReadiness(fixture, {minimumCandidateCases:100,minimumControlCases:100,minimumControlSymbols:20});
  assert.equal(result.study_integrity.checks.independent_control_time_anchor_minimum_met, true);
  assert.equal(result.study_integrity.checks.independent_control_symbol_minimum_met, false);
  assert.equal(result.study_integrity.passed, false);
});
