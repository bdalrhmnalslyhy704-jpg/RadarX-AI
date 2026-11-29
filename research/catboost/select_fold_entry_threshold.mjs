import {readFile,writeFile} from 'node:fs/promises';
import {summarizeTcnLstmRankingExecutionSelection} from '../../phase2/core/temporal-lstm-hybrid.mjs';
import {
  maskRankingScoresByPositiveNetReturnProbability,
  MIN_POSITIVE_NET_RETURN_PROBABILITY
} from './positive_net_return_gate.mjs';

const [inputPath,outputPath]=process.argv.slice(2);
if(!inputPath||!outputPath)
  throw new Error('RANKER_THRESHOLD_SELECTION_ARGUMENTS_REQUIRED');

const input=JSON.parse(await readFile(inputPath,'utf8'));
if(input.schema!=='RADARX_BUILD224_RANKER_TRAIN_ONLY_POLICY_SELECTION_V1'||
  !Array.isArray(input.rows)||input.rows.length<20||
  !Array.isArray(input.ranker_scores)||input.ranker_scores.length!==input.rows.length||
  !Array.isArray(input.logistic_scores)||input.logistic_scores.length!==input.rows.length||
  !Array.isArray(input.positive_net_return_probabilities)||
  input.positive_net_return_probabilities.length!==input.rows.length)
  throw new Error('RANKER_THRESHOLD_SELECTION_INPUT_ALIGNMENT_INVALID');
if(!input.rows.every((row,index)=>index===0||
  Number(input.rows[index-1].at)<=Number(row.at)))
  throw new Error('RANKER_THRESHOLD_SELECTION_ROWS_NOT_CHRONOLOGICAL');

const profitabilityGate=maskRankingScoresByPositiveNetReturnProbability(
  input.ranker_scores,input.positive_net_return_probabilities,
  MIN_POSITIVE_NET_RETURN_PROBABILITY
);
const gatedLogisticScores=maskRankingScoresByPositiveNetReturnProbability(
  input.logistic_scores,input.positive_net_return_probabilities,
  MIN_POSITIVE_NET_RETURN_PROBABILITY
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
  schema:'RADARX_BUILD224_RANKER_TRAIN_ONLY_ENTRY_POLICY_SELECTION_V1',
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
    minimum_probability:profitabilityGate.minimum_probability,
    eligible_rows:profitabilityGate.eligible_rows,
    ineligible_rows:profitabilityGate.ineligible_rows,
    applied_before_top1:true,
    same_eligibility_mask_for_logistic_anchor:true,
    probability_threshold_fixed_not_selected_on_selection_rows:true
  },
  complete_report:report
};
await writeFile(outputPath,JSON.stringify(output,null,2)+'\n');
process.stdout.write(JSON.stringify({
  status:output.status,fold:output.source_fold,threshold:output.threshold,
  percentile:output.percentile,selected_trade_count:output.selected_trade_count,
  selection_passed:output.selection_passed,
  profitability_gate:output.profitability_gate
})+'\n');
