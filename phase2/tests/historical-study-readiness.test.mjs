import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateHistoricalStudyReadiness} from '../core/historical-study-readiness.mjs';

function reportFixture(overrides = {}) {
  const strict = {
    cases_with_strict_gate_audit: 36,
    cases: 36,
    positive_cases: 32,
    negative_cases: 4,
    candidate_detected_cases: 21,
    true_positive_cases: 17,
    false_positive_cases: 4,
    false_negative_cases: 15,
    true_negative_cases: 0,
    candidate_event_precision_pct: 80.95,
    positive_event_recall_pct: 53.13,
    negative_case_specificity_pct: 0,
    negative_case_false_positive_rate_pct: 100
  };
  const audit = {
    cases: 36,
    complete_cases: 36,
    positive_cases: 32,
    negative_cases: 4,
    candidate_detected_cases: 36,
    true_positive_cases: 32,
    false_positive_cases: 4,
    false_negative_cases: 0,
    true_negative_cases: 0,
    candidate_event_precision_pct: 88.89,
    positive_event_recall_pct: 100,
    negative_case_specificity_pct: 0,
    negative_case_false_positive_rate_pct: 100,
    by_cohort: {
      USER_SCREENSHOT_CANDIDATE: {cases: 27},
      CONTROL: {cases: 24}
    },
    strict_candidate_metrics: strict
  };
  return {
    coverage: {
      complete: true,
      expected_case_ids: 36,
      processed_cases: 36,
      complete_replays: 36,
      failed_or_skipped_cases: 0,
      independent_control_anchor_cases: 24,
      independent_control_symbol_count: 24,
      control_sampling_dependence: 'ONE_RANDOM_TIME_ANCHOR_PER_CONTROL_SYMBOL',
      missing_or_failed_case_ids: []
    },
    candidate_shadow_metrics: audit,
    metrics: {accepted_decisions: 0},
    detector_profile: {live_notification_simulated: false},
    policy: {paper_trading: true, real_order_execution: false},
    ...overrides
  };
}

test('complete replay coverage passes integrity while a zero-specificity detector is explicitly NO_GO', () => {
  const result = evaluateHistoricalStudyReadiness(reportFixture(),{minimumControlCases:20});
  assert.equal(result.study_integrity.status, 'COMPLETE');
  assert.equal(result.study_integrity.passed, true);
  assert.equal(result.study_integrity.checks.all_expected_replays_complete, true);
  assert.equal(result.detector_efficacy.status, 'NO_GO');
  assert.equal(result.detector_efficacy.strict_gate.negative_false_positive_rate_pct, 100);
  assert.equal(result.execution_scope.accepted_decisions, 0);
  assert.equal(result.execution_scope.real_order_execution, false);
});

test('an incomplete replay cannot pass merely because 27 candidates and enough controls exist', () => {
  const fixture = reportFixture();
  fixture.coverage.complete = false;
  fixture.coverage.processed_cases = 35;
  fixture.coverage.complete_replays = 35;
  fixture.coverage.failed_or_skipped_cases = 1;
  fixture.coverage.missing_or_failed_case_ids = ['CONTROL:TRXUSDT'];
  fixture.candidate_shadow_metrics.complete_cases = 35;
  fixture.candidate_shadow_metrics.cases = 35;
  fixture.candidate_shadow_metrics.strict_candidate_metrics.cases_with_strict_gate_audit = 35;
  fixture.candidate_shadow_metrics.strict_candidate_metrics.cases = 35;

  const result = evaluateHistoricalStudyReadiness(fixture,{minimumControlCases:20});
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
  const result = evaluateHistoricalStudyReadiness(fixture,{minimumControlCases:20});
  assert.equal(result.study_integrity.checks.control_case_minimum_met,true);
  assert.equal(result.study_integrity.checks.independent_control_time_anchor_minimum_met,false);
  assert.equal(result.study_integrity.passed,false);
});

test('unique control symbol diversity is a separate mandatory gate from repeated time windows',()=>{
  const fixture=reportFixture();
  fixture.coverage.independent_control_anchor_cases=120;
  fixture.coverage.independent_control_symbol_count=12;
  const result=evaluateHistoricalStudyReadiness(fixture,{minimumControlCases:100,minimumControlSymbols:20});
  assert.equal(result.study_integrity.checks.independent_control_time_anchor_minimum_met,true);
  assert.equal(result.study_integrity.checks.independent_control_symbol_minimum_met,false);
  assert.equal(result.study_integrity.passed,false);
});
