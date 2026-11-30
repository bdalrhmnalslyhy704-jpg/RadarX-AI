import {readFile,writeFile} from 'node:fs/promises';
import {summarizeTcnLstmRankingExecutionSelection} from '../../phase2/core/temporal-lstm-hybrid.mjs';
import {maskRankingScoresByPositiveNetReturnProbability} from './positive_net_return_gate.mjs';

const [inputPath,outputPath]=process.argv.slice(2);
if(!inputPath||!outputPath)
  throw new Error('RANKER_THRESHOLD_SELECTION_ARGUMENTS_REQUIRED');

const input=JSON.parse(await readFile(inputPath,'utf8'));
if(input.schema!=='RADARX_BUILD224_RANKER_TRAIN_ONLY_POLICY_SELECTION_V2'||
  !Array.isArray(input.rows)||input.rows.length<20||
  !Array.isArray(input.ranker_scores)||input.ranker_scores.length!==input.rows.length||
  !Array.isArray(input.logistic_scores)||input.logistic_scores.length!==input.rows.length||
  !Array.isArray(input.positive_net_return_probabilities)||
  input.positive_net_return_probabilities.length!==input.rows.length||
  !Array.isArray(input.logistic_positive_net_return_probabilities)||
  input.logistic_positive_net_return_probabilities.length!==input.rows.length||
  input.logistic_positive_net_return_probabilities.some(value=>
    typeof value!=='number'||!Number.isFinite(value)||value<0||value>1)||
  !Array.isArray(input.profitability_probability_threshold_grid)||
  !input.profitability_probability_threshold_grid.length||
  input.profitability_probability_threshold_grid.some(value=>
    typeof value!=='number'||!Number.isFinite(value)||value<0||value>1)||
  new Set(input.profitability_probability_threshold_grid).size!==
    input.profitability_probability_threshold_grid.length)
  throw new Error('RANKER_THRESHOLD_SELECTION_INPUT_ALIGNMENT_INVALID');
if(!input.rows.every((row,index)=>index===0||
  Number(input.rows[index-1].at)<=Number(row.at)))
  throw new Error('RANKER_THRESHOLD_SELECTION_ROWS_NOT_CHRONOLOGICAL');

const decisionBucketMs=15*60_000;
const minimumEligibleDecisionGroups=Number(
  input.minimum_eligible_decision_groups??20
);
if(!Number.isInteger(minimumEligibleDecisionGroups)||
  minimumEligibleDecisionGroups<20)
  throw new Error('PROFITABILITY_GATE_MINIMUM_ELIGIBLE_GROUPS_INVALID');

const probabilityThresholdGrid=input.profitability_probability_threshold_grid
  .map(Number).sort((a,b)=>b-a);
const eligibilityGrid=probabilityThresholdGrid.map(threshold=>{
  const buckets=new Set();
  let eligibleRows=0;
  for(let index=0;index<input.rows.length;index++){
    if(Number(input.positive_net_return_probabilities[index])>=threshold){
      eligibleRows++;
      buckets.add(Math.floor(Number(input.rows[index].at)/decisionBucketMs));
    }
  }
  return {
    minimum_probability:threshold,
    eligible_rows:eligibleRows,
    eligible_decision_groups:buckets.size
  };
});
// Choose the strictest predeclared probability cutoff that preserves at
// least the minimum number of possible Top-1 decisions. This support check
// uses predictions only; it does not inspect realized returns or outcomes.
const supportCandidates=eligibilityGrid.filter(item=>
  item.eligible_decision_groups>=minimumEligibleDecisionGroups
);
const selectedGateThreshold=supportCandidates.length
  ?supportCandidates[0].minimum_probability
  :eligibilityGrid.slice().sort((a,b)=>
    b.eligible_decision_groups-a.eligible_decision_groups||
    b.minimum_probability-a.minimum_probability
  )[0].minimum_probability;
const selectedGateSupport=eligibilityGrid.find(item=>
  item.minimum_probability===selectedGateThreshold
);
const thresholdSupportPassed=
  selectedGateSupport.eligible_decision_groups>=minimumEligibleDecisionGroups;
const logisticReferenceEligibleBuckets=new Set();
let logisticReferenceEligibleRows=0;
for(let index=0;index<input.rows.length;index++){
  if(Number(input.logistic_positive_net_return_probabilities[index])>=selectedGateThreshold){
    logisticReferenceEligibleRows++;
    logisticReferenceEligibleBuckets.add(
      Math.floor(Number(input.rows[index].at)/decisionBucketMs)
    );
  }
}

const profitabilityGate=maskRankingScoresByPositiveNetReturnProbability(
  input.ranker_scores,input.positive_net_return_probabilities,
  selectedGateThreshold
);
const gatedLogisticScores=maskRankingScoresByPositiveNetReturnProbability(
  input.logistic_scores,input.positive_net_return_probabilities,
  selectedGateThreshold
);
const report=summarizeTcnLstmRankingExecutionSelection(
  input.rows,profitabilityGate.scores,gatedLogisticScores.scores,{
    roundTripCostBps:30,
    minimumTrades:20,
    minimumWinRatePct:55,
    maximumDrawdownPct:8
  }
);
if(report.status!=='EVALUATED'||
  !Number.isFinite(Number(report.selected_minimum_rank_score_threshold)))
  throw new Error('RANKER_THRESHOLD_SELECTION_DID_NOT_RETURN_FROZEN_THRESHOLD:'+
    JSON.stringify({
      status:report.status,reason:report.reason,
      selected_minimum_rank_score_threshold:report.selected_minimum_rank_score_threshold
    }));
const output={
  schema:'RADARX_BUILD224_RANKER_TRAIN_ONLY_ENTRY_POLICY_SELECTION_V3',
  status:'SELECTED_FROM_TRAINING_ONLY_POLICY_BLOCK',
  source_partition:'OUTER_TRAINING_POLICY_SELECTION_BLOCK',
  source_fold:input.fold,
  training_only:true,
  threshold:report.selected_minimum_rank_score_threshold,
  percentile:report.selected_abstention_percentile,
  selected_trade_count:report.selected_trade_count,
  selection_metrics:report.selected_trial?.model_metrics??null,
  matched_logistic_metrics:report.selected_trial?.logistic_anchor_metrics??null,
  selection_gates:report.selected_trial?.gates??null,
  selection_passed:report.passed===true,
  selection_reason:report.reason??null,
  profitability_gate:{
    schema:profitabilityGate.schema,
    target:profitabilityGate.target,
    minimum_probability:selectedGateThreshold,
    threshold_selection_method:
      'STRICTEST_PREDECLARED_CUTOFF_WITH_MINIMUM_ELIGIBLE_DECISION_GROUP_SUPPORT',
    threshold_selected_on_policy_selection_rows:true,
    threshold_selection_used_realized_outcomes:false,
    threshold_frozen_before_oof:true,
    threshold_support_passed:thresholdSupportPassed,
    minimum_eligible_decision_groups:minimumEligibleDecisionGroups,
    eligible_decision_groups:selectedGateSupport.eligible_decision_groups,
    eligible_rows:profitabilityGate.eligible_rows,
    ineligible_rows:profitabilityGate.ineligible_rows,
    logistic_reference_at_same_probability_cutoff:{
      eligible_rows:logisticReferenceEligibleRows,
      eligible_decision_groups:logisticReferenceEligibleBuckets.size,
      cutoff_source:'CATBOOST_HEAD_TRAIN_ONLY_SUPPORT_SELECTION',
      no_logistic_threshold_tuned_on_selection_rows:true
    },
    threshold_grid:eligibilityGrid,
    applied_before_top1:true,
    same_eligibility_mask_for_logistic_anchor:true
  },
  complete_report:report
};
await writeFile(outputPath,JSON.stringify(output,null,2)+'\n');
process.stdout.write(JSON.stringify({
  status:output.status,fold:output.source_fold,rank_threshold:output.threshold,
  percentile:output.percentile,selected_trade_count:output.selected_trade_count,
  selection_passed:output.selection_passed,
  profitability_gate:output.profitability_gate
})+'\n');
