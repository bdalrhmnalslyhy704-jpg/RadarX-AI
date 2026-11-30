function count(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function percentage(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function summarizeDiscrimination(metrics = {}) {
  const negativeCases = count(metrics.negative_cases) ?? 0;
  const falsePositives = count(metrics.false_positive_cases) ?? 0;
  const trueNegatives = count(metrics.true_negative_cases) ?? 0;
  const falsePositiveRate = percentage(metrics.negative_case_false_positive_rate_pct);
  const allNegativesFlagged = negativeCases > 0 &&
    falsePositives === negativeCases && trueNegatives === 0;

  let status = 'PROVISIONAL_REVIEW';
  if (negativeCases === 0) status = 'NOT_EVALUABLE_NO_NEGATIVE_CASES';
  else if (allNegativesFlagged) status = 'NO_GO_ALL_NEGATIVE_CASES_FLAGGED';
  else if (negativeCases < 10) status = 'INSUFFICIENT_NEGATIVE_CONTROLS';

  return {
    status,
    cases: count(metrics.cases),
    positive_cases: count(metrics.positive_cases),
    negative_cases: negativeCases,
    detected_cases: count(metrics.candidate_detected_cases),
    true_positive_cases: count(metrics.true_positive_cases),
    false_positive_cases: falsePositives,
    false_negative_cases: count(metrics.false_negative_cases),
    true_negative_cases: trueNegatives,
    precision_pct: percentage(metrics.candidate_event_precision_pct),
    positive_recall_pct: percentage(metrics.positive_event_recall_pct),
    negative_false_positive_rate_pct: falsePositiveRate,
    negative_specificity_pct: percentage(metrics.negative_case_specificity_pct)
  };
}

/**
 * Separate reproducible replay/data integrity from detector efficacy.
 * A completed replay may correctly return NO_GO for the detector.
 */
export function evaluateHistoricalStudyReadiness(report = {}, {
  minimumCandidateCases = 100,
  minimumControlCases = 100,
  minimumControlSymbols = 20
} = {}) {
  const coverage = report.coverage ?? {};
  const audit = report.candidate_shadow_metrics ?? {};
  const strict = audit.strict_candidate_metrics ?? {};
  const candidates = audit.by_cohort?.USER_SCREENSHOT_CANDIDATE ?? {};
  const controls = audit.by_cohort?.CONTROL ?? {};

  const expectedCases = count(coverage.expected_case_ids);
  const processedCases = count(coverage.processed_cases);
  const completeReplays = count(coverage.complete_replays);
  const failedCases = count(coverage.failed_or_skipped_cases);
  const missingIds = coverage.missing_or_failed_case_ids;
  const completeMetricCases = count(audit.complete_cases);
  const metricCases = count(audit.cases);
  const strictAuditCases = count(strict.cases_with_strict_gate_audit);
  const candidateCases = count(candidates.cases);
  const controlCases = count(controls.cases);
  const independentControlAnchors = count(coverage.independent_control_anchor_cases);
  const independentControlSymbols = count(coverage.independent_control_symbol_count);
  const candidateRandomAnchors = count(coverage.candidate_random_time_anchor_cases);
  const candidateRandomSymbols = count(coverage.candidate_random_time_symbol_count);

  const checks = {
    coverage_flag_complete: coverage.complete === true,
    expected_case_count_present: expectedCases !== null && expectedCases > 0,
    all_cases_processed: expectedCases !== null && processedCases === expectedCases,
    all_expected_replays_complete: expectedCases !== null && completeReplays === expectedCases,
    no_failed_or_skipped_cases: failedCases === 0,
    explicit_empty_gap_list: Array.isArray(missingIds) && missingIds.length === 0,
    candidate_case_minimum_met: candidateCases !== null && candidateCases >= minimumCandidateCases,
    candidate_random_time_anchor_minimum_met: candidateRandomAnchors !== null && candidateRandomAnchors >= minimumCandidateCases,
    candidate_random_time_symbol_minimum_met: candidateRandomSymbols !== null && candidateRandomSymbols >= minimumControlSymbols,
    all_symbol_cohorts_use_random_time_anchors: coverage.all_symbol_cohorts_random_time_sampled === true,
    control_case_minimum_met: controlCases !== null && controlCases >= minimumControlCases,
    independent_control_time_anchor_minimum_met: independentControlAnchors !== null && independentControlAnchors >= minimumControlCases,
    independent_control_symbol_minimum_met: independentControlSymbols !== null && independentControlSymbols >= minimumControlSymbols,
    audit_case_count_matches: completeMetricCases !== null && completeMetricCases === completeReplays &&
      metricCases === completeReplays,
    strict_gate_audit_covers_all_cases: strictAuditCases !== null && strictAuditCases === completeReplays
  };
  const integrityPassed = Object.values(checks).every(Boolean);

  const broad = summarizeDiscrimination(audit);
  const strictSummary = summarizeDiscrimination(strict);
  const efficacyStatus = [broad.status, strictSummary.status].includes('NO_GO_ALL_NEGATIVE_CASES_FLAGGED')
    ? 'NO_GO'
    : [broad.status, strictSummary.status].includes('NOT_EVALUABLE_NO_NEGATIVE_CASES')
      ? 'NOT_EVALUABLE'
      : [broad.status, strictSummary.status].includes('INSUFFICIENT_NEGATIVE_CONTROLS')
        ? 'INSUFFICIENT_NEGATIVE_CONTROLS'
        : 'PROVISIONAL_REVIEW';

  return {
    schema_version: 'RADARX_HISTORICAL_STUDY_READINESS_V1',
    study_integrity: {
      status: integrityPassed ? 'COMPLETE' : 'INCOMPLETE',
      passed: integrityPassed,
      expected_cases: expectedCases,
      processed_cases: processedCases,
      complete_replays: completeReplays,
      failed_or_skipped_cases: failedCases,
      missing_or_failed_case_ids: Array.isArray(missingIds) ? missingIds : null,
      candidate_cases: candidateCases,
      control_cases: controlCases,
      independent_control_time_anchors: independentControlAnchors,
      independent_control_symbols: independentControlSymbols,
      candidate_random_time_anchors: candidateRandomAnchors,
      candidate_random_time_symbols: candidateRandomSymbols,
      all_symbol_cohorts_random_time_sampled:coverage.all_symbol_cohorts_random_time_sampled===true,
      control_sampling_dependence:coverage.control_sampling_dependence??'ONE_RANDOM_TIME_ANCHOR_PER_CONTROL_SYMBOL',
      checks
    },
    detector_efficacy: {
      status: efficacyStatus,
      broad_watch: broad,
      strict_gate: strictSummary,
      reason: efficacyStatus === 'NO_GO'
        ? 'The detector flagged every labeled-negative control case; observed specificity is zero in this cohort.'
        : efficacyStatus === 'NOT_EVALUABLE'
          ? 'No negative cases were available to estimate specificity.'
          : efficacyStatus === 'INSUFFICIENT_NEGATIVE_CONTROLS'
            ? 'Fewer than ten negative controls are available; any apparent specificity remains provisional.'
            : 'Discrimination metrics require independent review and a larger holdout.'
    },
    execution_scope: {
      accepted_decisions: count(report.metrics?.accepted_decisions) ?? 0,
      live_notification_simulated: report.detector_profile?.live_notification_simulated === true,
      historical_orderbook_replayed: audit.limitations?.orderbook_and_push_delivery_not_replayed === false,
      paper_trading: report.policy?.paper_trading === true,
      real_order_execution: report.policy?.real_order_execution === true
    }
  };
}
