import test from 'node:test';
import assert from 'node:assert/strict';
import {buildShadowCandidateMetrics} from '../core/historical-shadow-candidate-metrics.mjs';

const record=(case_id,cohort,positive,detected,status='COMPLETE',extra={})=>({
  case_id,cohort,positive_event_label:positive,status,
  candidate_shadow:{
    candidate_detected_before_anchor:detected,
    detected_steps:detected?4:0,
    raw_detected_steps:detected?20:0,
    core_trigger_detected_steps:0,
    accepted_before_anchor:false,
    strict_candidate_detected_before_anchor:false,
    ...extra
  }
});

test('candidate shadow metrics separate event detection from accepted alerts',()=>{
  const report=buildShadowCandidateMetrics([
    record('p1','USER_SCREENSHOT_CANDIDATE',true,true,'COMPLETE',{strict_candidate_detected_before_anchor:true}),
    record('p2','USER_SCREENSHOT_CANDIDATE',true,false,'COMPLETE',{strict_candidate_detected_before_anchor:false}),
    record('n1','CONTROL',false,true,'COMPLETE',{strict_candidate_detected_before_anchor:false}),
    record('n2','CONTROL',false,false,'COMPLETE',{strict_candidate_detected_before_anchor:false}),
    record('n3','CONTROL',false,true,'INCOMPLETE_REPLAY')
  ]);
  assert.equal(report.complete_cases,4);
  assert.equal(report.incomplete_cases,1);
  assert.deepEqual(report.incomplete_case_ids,['n3']);
  assert.equal(report.true_positive_cases,1);
  assert.equal(report.false_negative_cases,1);
  assert.equal(report.false_positive_cases,1);
  assert.equal(report.true_negative_cases,1);
  assert.equal(report.candidate_event_precision_pct,50);
  assert.equal(report.positive_event_recall_pct,50);
  assert.equal(report.negative_case_specificity_pct,50);
  assert.equal(report.candidate_shadow_steps,8);
  assert.equal(report.raw_candidate_steps,40);
  assert.equal(report.accepted_decision_cases,0);
  assert.equal(report.strict_candidate_metrics.true_positive_cases,1);
  assert.equal(report.strict_candidate_metrics.false_negative_cases,1);
  assert.equal(report.strict_candidate_metrics.false_positive_cases,0);
  assert.equal(report.strict_candidate_metrics.negative_case_false_positive_rate_pct,0);
  assert.equal(report.limitations.shadow_mode_does_not_simulate_accepted_notifications,true);
});

test('case-level metrics omit unknown or incomplete labels and preserve cohort breakdown',()=>{
  const report=buildShadowCandidateMetrics([
    record('p','USER_SCREENSHOT_CANDIDATE',true,true),
    record('n','CONTROL',false,false),
    {...record('u','CONTROL',null,true),positive_event_label:null},
    record('x','CONTROL',false,true,'INCOMPLETE_REPLAY')
  ]);
  assert.equal(report.complete_cases,2);
  assert.deepEqual(Object.keys(report.by_cohort),['CONTROL','USER_SCREENSHOT_CANDIDATE']);
  assert.equal(report.by_cohort.CONTROL.cases,1);
  assert.equal(report.by_cohort.USER_SCREENSHOT_CANDIDATE.positive_event_recall_pct,100);
  assert.equal(report.positive_cases,1);
  assert.equal(report.negative_cases,1);
});

test('fixed lead windows use the most recent pre-anchor candidate without treating missing times as zero',()=>{
  const report=buildShadowCandidateMetrics([
    record('p30','USER_SCREENSHOT_CANDIDATE',true,true,'COMPLETE',{
      nearest_candidate_lead_minutes:30,nearest_strict_lead_minutes:30,
      strict_candidate_detected_before_anchor:true
    }),
    record('p300','USER_SCREENSHOT_CANDIDATE',true,true,'COMPLETE',{
      nearest_candidate_lead_minutes:300,nearest_strict_lead_minutes:300,
      strict_candidate_detected_before_anchor:true
    }),
    record('n15','CONTROL',false,true,'COMPLETE',{
      nearest_candidate_lead_minutes:15,nearest_strict_lead_minutes:15,
      strict_candidate_detected_before_anchor:true
    }),
    record('n180','CONTROL',false,true,'COMPLETE',{
      nearest_candidate_lead_minutes:180,nearest_strict_lead_minutes:180,
      strict_candidate_detected_before_anchor:true
    }),
    record('nNone','CONTROL',false,false,'COMPLETE',{
      nearest_candidate_lead_minutes:null,nearest_strict_lead_minutes:null,
      strict_candidate_detected_before_anchor:false
    })
  ]);
  const broad1h=report.lead_window_metrics.broad.find(row=>row.lead_window_hours===1);
  assert.equal(broad1h.true_positive_cases,1);
  assert.equal(broad1h.false_positive_cases,1);
  assert.equal(broad1h.false_negative_cases,1);
  assert.equal(broad1h.true_negative_cases,2);
  assert.equal(broad1h.positive_recall_pct,50);
  assert.equal(broad1h.negative_false_positive_rate_pct,33.33);
  const strict4h=report.lead_window_metrics.strict.find(row=>row.lead_window_hours===4);
  assert.equal(strict4h.true_positive_cases,1);
  assert.equal(strict4h.false_positive_cases,2);
  assert.equal(strict4h.false_negative_cases,1);
  assert.equal(strict4h.true_negative_cases,1);
  assert.equal(report.lead_window_metrics.windows_hours.length,8);
});

test('multiple time anchors remain clustered under one control symbol',()=>{
  const control=row=>({
    case_id:row.case_id,symbol:'TRXUSDT',cohort:'CONTROL',positive_event_label:false,status:'COMPLETE',
    candidate_shadow:{
      candidate_detected_before_anchor:row.detected,
      strict_candidate_detected_before_anchor:row.detected,
      detected_steps:row.detected?1:0,raw_detected_steps:row.detected?3:0,
      core_trigger_detected_steps:0,accepted_before_anchor:false,
      nearest_candidate_lead_minutes:row.detected?25:null,
      nearest_strict_lead_minutes:row.detected?25:null
    }
  });
  const report=buildShadowCandidateMetrics([
    control({case_id:'c1',detected:true}),
    control({case_id:'c2',detected:false}),
    control({case_id:'c3',detected:true}),
    record('p1','USER_SCREENSHOT_CANDIDATE',true,true,'COMPLETE',{
      nearest_candidate_lead_minutes:20,nearest_strict_lead_minutes:20,
      strict_candidate_detected_before_anchor:true
    })
  ]);
  assert.equal(report.control_sample_design.random_time_control_anchor_cases,3);
  assert.equal(report.control_sample_design.unique_control_symbols,1);
  assert.equal(report.control_sample_design.inferential_unit,'SYMBOL_CLUSTER_NOT_INDIVIDUAL_TIME_WINDOW');
  assert.equal(report.limitations.repeated_random_time_windows_must_be_clustered_by_symbol,true);
  assert.equal(report.limitations.case_level_precision_is_not_an_estimate_of_live_alert_precision,true);
});

test('screenshot cohort membership never declares a positive event',()=>{
  const report=buildShadowCandidateMetrics([
    record('candidate-positive','USER_SCREENSHOT_CANDIDATE',true,true,'COMPLETE',{
      nearest_candidate_lead_minutes:20,nearest_strict_lead_minutes:20,
      strict_candidate_detected_before_anchor:true
    }),
    record('candidate-negative','USER_SCREENSHOT_CANDIDATE',false,false,'COMPLETE',{
      nearest_candidate_lead_minutes:null,nearest_strict_lead_minutes:null,
      strict_candidate_detected_before_anchor:false
    }),
    record('control-negative','CONTROL',false,false,'COMPLETE',{
      nearest_candidate_lead_minutes:null,nearest_strict_lead_minutes:null,
      strict_candidate_detected_before_anchor:false
    })
  ]);
  assert.equal(report.by_cohort.USER_SCREENSHOT_CANDIDATE.positive_cases,1);
  assert.equal(report.by_cohort.USER_SCREENSHOT_CANDIDATE.negative_cases,1);
  assert.equal(report.control_sample_design.screenshot_membership_does_not_assign_event_labels,true);
  assert.equal(report.control_sample_design.candidate_and_control_anchors_are_both_outcome_blind,true);
  assert.equal(report.limitations.screenshot_membership_is_not_used_as_a_positive_event_label,true);
  assert.equal(report.limitations.both_cohorts_use_outcome_blind_random_time_anchors,true);
});
