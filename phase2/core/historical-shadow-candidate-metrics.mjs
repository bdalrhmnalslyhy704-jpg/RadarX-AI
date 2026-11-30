const pct=(value,total)=>total>0?Number((100*value/total).toFixed(2)):null;

const LEAD_WINDOWS_HOURS=Object.freeze([0.5,1,2,4,6,8,12,24]);

function leadWindowConfusion(rows,leadField,hours){
  const positive=rows.filter(row=>row.positive_event_label===true);
  const negative=rows.filter(row=>row.positive_event_label===false);
  const detected=row=>{
    const lead=row?.candidate_shadow?.[leadField];
    return typeof lead==='number'&&Number.isFinite(lead)&&lead>=0&&lead<=hours*60;
  };
  const tp=positive.filter(detected).length;
  const fp=negative.filter(detected).length;
  const fn=positive.length-tp,tn=negative.length-fp;
  const predicted=tp+fp;
  return {
    lead_window_hours:hours,
    cases:rows.length,positive_cases:positive.length,negative_cases:negative.length,
    detected_cases:predicted,true_positive_cases:tp,false_positive_cases:fp,
    false_negative_cases:fn,true_negative_cases:tn,
    precision_pct:pct(tp,predicted),
    positive_recall_pct:pct(tp,positive.length),
    negative_specificity_pct:pct(tn,negative.length),
    negative_false_positive_rate_pct:pct(fp,negative.length)
  };
}
const validCase=row=>row&&row.status==='COMPLETE'&&typeof row.positive_event_label==='boolean'&&
  typeof row.candidate_shadow?.candidate_detected_before_anchor==='boolean';

function cohortConfusion(rows,detectedField='candidate_detected_before_anchor'){
  const positive=rows.filter(row=>row.positive_event_label===true);
  const negative=rows.filter(row=>row.positive_event_label===false);
  const tp=positive.filter(row=>row.candidate_shadow[detectedField]===true).length;
  const fn=positive.length-tp;
  const fp=negative.filter(row=>row.candidate_shadow[detectedField]===true).length;
  const tn=negative.length-fp;
  const detected=tp+fp;
  return {
    cases:rows.length,positive_cases:positive.length,negative_cases:negative.length,
    candidate_detected_cases:detected,true_positive_cases:tp,false_positive_cases:fp,
    false_negative_cases:fn,true_negative_cases:tn,
    candidate_event_precision_pct:pct(tp,detected),
    positive_event_recall_pct:pct(tp,positive.length),
    negative_case_specificity_pct:pct(tn,negative.length),
    negative_case_false_positive_rate_pct:pct(fp,negative.length),
    candidate_detection_case_rate_pct:pct(detected,rows.length),
    candidate_shadow_steps:rows.reduce((sum,row)=>sum+Math.max(0,Number(row.candidate_shadow.detected_steps)||0),0),
    raw_candidate_steps:rows.reduce((sum,row)=>sum+Math.max(0,Number(row.candidate_shadow.raw_detected_steps)||0),0),
    core_trigger_candidate_steps:rows.reduce((sum,row)=>sum+Math.max(0,Number(row.candidate_shadow.core_trigger_detected_steps)||0),0),
    accepted_decision_cases:rows.filter(row=>row.candidate_shadow.accepted_before_anchor===true).length
  };
}

/**
 * Case-level audit for a candidate-only replay. The output is not push precision:
 * shadow candidates are not accepted notifications or executed trades.
 */
export function buildShadowCandidateMetrics(records=[]){
  const complete=(Array.isArray(records)?records:[]).filter(validCase);
  const incomplete=(Array.isArray(records)?records:[]).filter(row=>row&&row.status!=='COMPLETE');
  const byCohort={};
  for(const cohort of [...new Set(complete.map(row=>String(row.cohort??'UNKNOWN')))].sort()){
    byCohort[cohort]=cohortConfusion(complete.filter(row=>String(row.cohort??'UNKNOWN')===cohort));
  }
  const overall=cohortConfusion(complete);
  const controlRows=complete.filter(row=>String(row.cohort??'').toUpperCase()==='CONTROL');
  const controlSymbols=new Set(controlRows.map(row=>String(row.symbol??'').toUpperCase()).filter(Boolean));
  const controlSymbolCounts=new Map();
  for(const row of controlRows){
    const symbol=String(row.symbol??'').toUpperCase();
    if(symbol)controlSymbolCounts.set(symbol,(controlSymbolCounts.get(symbol)||0)+1);
  }
  const strictComplete=complete.filter(row=>typeof row.candidate_shadow?.strict_candidate_detected_before_anchor==='boolean');
  const strictByCohort={};
  for(const cohort of [...new Set(strictComplete.map(row=>String(row.cohort??'UNKNOWN')))].sort()){
    strictByCohort[cohort]=cohortConfusion(strictComplete.filter(row=>String(row.cohort??'UNKNOWN')===cohort),'strict_candidate_detected_before_anchor');
  }
  const strictOverall=cohortConfusion(strictComplete,'strict_candidate_detected_before_anchor');
  return {
    schema_version:'RADARX_SHADOW_CANDIDATE_CASE_METRICS_V1',
    interpretation:'CASE_LEVEL_CANDIDATE_DETECTION_ONLY_NOT_PUSH_OR_TRADE_PERFORMANCE',
    complete_cases:complete.length,incomplete_cases:incomplete.length,
    incomplete_case_ids:incomplete.map(row=>row.case_id),
    ...overall,
    by_cohort:byCohort,
    control_sample_design:{
      random_time_control_anchor_cases:controlRows.length,
      unique_control_symbols:controlSymbols.size,
      repeated_windows_per_symbol:true,
      symbol_cluster_sizes:Object.fromEntries([...controlSymbolCounts.entries()].sort((a,b)=>a[0].localeCompare(b[0]))),
      inferential_unit:'SYMBOL_CLUSTER_NOT_INDIVIDUAL_TIME_WINDOW',
      screenshot_selected_symbol_cohort_is_outcome_selected:true,
      screenshot_membership_does_not_assign_event_labels:true,
      candidate_and_control_anchors_are_both_outcome_blind:true,
      case_level_precision_is_not_live_alert_precision:true
    },
    lead_window_metrics:{
      definition:'A case counts as detected only when its most recent candidate timestamp falls within the fixed lead window immediately before the anchor. These are case-level diagnostics, not accepted alerts or trade outcomes.',
      windows_hours:[...LEAD_WINDOWS_HOURS],
      broad:LEAD_WINDOWS_HOURS.map(hours=>leadWindowConfusion(complete,'nearest_candidate_lead_minutes',hours)),
      strict:LEAD_WINDOWS_HOURS.map(hours=>leadWindowConfusion(strictComplete,'nearest_strict_lead_minutes',hours))
    },
    strict_candidate_metrics:{
      cases_with_strict_gate_audit:strictComplete.length,
      ...strictOverall,
      by_cohort:strictByCohort,
      definition:'Closed-candle score/band/data/risk gates plus live micro-fingerprint eligibility and the 750,000 USDT quote-volume floor; historical order-book/push delivery remain unavailable.'
    },
    limitations:{
      shadow_mode_does_not_simulate_accepted_notifications:true,
      orderbook_and_push_delivery_not_replayed:true,
      case_level_counts_are_not_independent_trade_samples:true,
      repeated_random_time_windows_must_be_clustered_by_symbol:true,
      screenshot_symbol_selection_is_outcome_selected_not_a_representative_symbol_sample:true,
      screenshot_membership_is_not_used_as_a_positive_event_label:true,
      both_cohorts_use_outcome_blind_random_time_anchors:true,
      case_level_precision_is_not_an_estimate_of_live_alert_precision:true,
      candidate_score_is_not_a_calibrated_probability:true
    }
  };
}
