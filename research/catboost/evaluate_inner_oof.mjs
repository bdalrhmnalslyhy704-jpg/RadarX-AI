import {readFile,writeFile} from 'node:fs/promises';
import {
  bootstrapInnerOofUncertainty,
  topKThresholdSignals,
  topKMatchedCountSignals,
  simulateFirstTouchPaperPortfolio,
  NEURAL_CLOSURE_PORTFOLIO_POLICY
} from '../../phase2/core/neural-closure-contracts.mjs';
import {
  maskRankingScoresByPositiveNetReturnProbability,
  MIN_POSITIVE_NET_RETURN_PROBABILITY,
  POSITIVE_NET_RETURN_TARGET
} from './positive_net_return_gate.mjs';

const [inputPath,outputPath]=process.argv.slice(2);
if(!inputPath||!outputPath)
  throw new Error('INNER_OOF_EVALUATOR_ARGUMENTS_REQUIRED');

const input=JSON.parse(await readFile(inputPath,'utf8'));
const rows=input.rows;
const logisticProbabilities=input.logistic_probabilities;
const logisticScores=input.logistic_rank_scores;
const rankerScores=input.pairlogit_ranker_scores;
const positiveNetReturnProbabilities=input.positive_net_return_probabilities;

if(input.schema!=='RADARX_BUILD224_INNER_OOF_EXECUTION_INPUT_V1'||
  !Array.isArray(rows)||!rows.length||
  !Array.isArray(logisticProbabilities)||logisticProbabilities.length!==rows.length||
  !Array.isArray(logisticScores)||logisticScores.length!==rows.length||
  !Array.isArray(rankerScores)||rankerScores.length!==rows.length||
  !Array.isArray(positiveNetReturnProbabilities)||
  positiveNetReturnProbabilities.length!==rows.length)
  throw new Error('INNER_OOF_EVALUATOR_INPUT_ALIGNMENT_INVALID');

const ordered=rows.every((row,index)=>index===0||
  Number(rows[index-1].at)<=Number(row.at));
if(!ordered)throw new Error('INNER_OOF_EVALUATOR_ROWS_NOT_CHRONOLOGICAL');

const roundTripCostBps=30;
const topKGrid=[1];
// Each row's score has already had its fold-specific, training-only
// execution threshold subtracted. A strict zero floor therefore applies the
// frozen threshold and permits genuine abstention on walk-forward OOF rows.
const frozenSelectionScoreFloor=0;
const positiveNetReturnGate=maskRankingScoresByPositiveNetReturnProbability(
  rankerScores,positiveNetReturnProbabilities,
  MIN_POSITIVE_NET_RETURN_PROBABILITY
);
const gatedRankerScores=positiveNetReturnGate.scores;
const gatedLogisticScores=maskRankingScoresByPositiveNetReturnProbability(
  logisticScores,positiveNetReturnProbabilities,
  MIN_POSITIVE_NET_RETURN_PROBABILITY
).scores;
const gatedProfitabilityLogistic=maskRankingScoresByPositiveNetReturnProbability(
  positiveNetReturnProbabilities,positiveNetReturnProbabilities,
  MIN_POSITIVE_NET_RETURN_PROBABILITY
);
const bootstrapRepetitions=Number(input.bootstrap_repetitions??1000);
if(!Number.isInteger(bootstrapRepetitions)||bootstrapRepetitions<100||bootstrapRepetitions>5000)
  throw new Error('INNER_OOF_BOOTSTRAP_REPETITIONS_INVALID');
const rankerSelection=topKThresholdSignals(
  rows,gatedRankerScores,1,frozenSelectionScoreFloor
);
const logisticMatchedSelection=topKMatchedCountSignals(
  rows,gatedLogisticScores,rankerSelection
);
const profitabilityLogisticMatchedSelection=topKMatchedCountSignals(
  rows,gatedProfitabilityLogistic.scores,rankerSelection
);
const portfolioOptions={
  threshold:0.5,
  roundTripCostBps,
  maxConcurrentPositions:NEURAL_CLOSURE_PORTFOLIO_POLICY.max_concurrent_positions,
  initialEquity:100
};
const rankerMetrics=simulateFirstTouchPaperPortfolio(
  rows,rankerSelection.probabilities,portfolioOptions
);
const logisticMetrics=simulateFirstTouchPaperPortfolio(
  rows,logisticMatchedSelection.probabilities,portfolioOptions
);
const profitabilityLogisticMetrics=simulateFirstTouchPaperPortfolio(
  rows,profitabilityLogisticMatchedSelection.probabilities,portfolioOptions
);

const bootstrap=bootstrapInnerOofUncertainty(rows,{
  LOGISTIC_REGRESSION:logisticProbabilities
},{
  executionScoresByPolicy:{
    PAIRLOGIT_RANKER:gatedRankerScores,
    LOGISTIC_MATCHED:gatedLogisticScores,
    PROFITABILITY_LOGISTIC_MATCHED:gatedProfitabilityLogistic.scores
  },
  executionPolicyConfigurations:{
    PAIRLOGIT_RANKER:{minimum_score:frozenSelectionScoreFloor},
    LOGISTIC_MATCHED:{match_trade_counts_with:'PAIRLOGIT_RANKER'},
    PROFITABILITY_LOGISTIC_MATCHED:{match_trade_counts_with:'PAIRLOGIT_RANKER'}
  },
  topKGrid,
  roundTripCostBps,
  repetitions:bootstrapRepetitions,
  blockLengthDays:3,
  seed:22429,
  maxConcurrentPositions:NEURAL_CLOSURE_PORTFOLIO_POLICY.max_concurrent_positions
});

const pairedLogistic=bootstrap.status==='AVAILABLE'
  ?bootstrap.execution?.paired_strategy_differences?.['1']
    ?.PAIRLOGIT_RANKER_MINUS_LOGISTIC_MATCHED?.net_pnl_pct??null
  :null;
const pairedProfitabilityLogistic=bootstrap.status==='AVAILABLE'
  ?bootstrap.execution?.paired_strategy_differences?.['1']
    ?.PAIRLOGIT_RANKER_MINUS_PROFITABILITY_LOGISTIC_MATCHED?.net_pnl_pct??null
  :null;
const complete=rankerMetrics.return_data_status==='COMPLETE'&&
  logisticMetrics.return_data_status==='COMPLETE'&&
  profitabilityLogisticMetrics.return_data_status==='COMPLETE';

const netReturnBoundaryPct=roundTripCostBps/100;
const positiveNetReturnLabels=rows.map(row=>
  Number(row.realized_return_pct)>netReturnBoundaryPct?1:0
);
let positiveNetReturnBrier=0;
let positiveNetReturnLogLoss=0;
let predictedPositiveCount=0;
let actualPositiveCount=0;
for(let index=0;index<rows.length;index++){
  const label=positiveNetReturnLabels[index];
  const probability=Math.min(1-1e-7,Math.max(1e-7,
    Number(positiveNetReturnProbabilities[index])));
  if(label===1)actualPositiveCount++;
  if(Number(positiveNetReturnProbabilities[index])>=
      MIN_POSITIVE_NET_RETURN_PROBABILITY)predictedPositiveCount++;
  positiveNetReturnBrier+=(Number(positiveNetReturnProbabilities[index])-label)**2;
  positiveNetReturnLogLoss+=-(label*Math.log(probability)+
    (1-label)*Math.log(1-probability));
}
positiveNetReturnBrier/=rows.length;
positiveNetReturnLogLoss/=rows.length;
const predictedPositiveTrue=positiveNetReturnLabels.reduce((sum,label,index)=>
  sum+(label===1&&Number(positiveNetReturnProbabilities[index])>=
    MIN_POSITIVE_NET_RETURN_PROBABILITY?1:0),0
);
const selectedSignalIndexes=rankerSelection.probabilities.flatMap((selected,index)=>
  selected===1?[index]:[]
);
const selectedProfitabilityLogisticIndexes=profitabilityLogisticMatchedSelection.probabilities
  .flatMap((selected,index)=>selected===1?[index]:[]);
const profitabilityLogisticSelectedProbabilities=selectedProfitabilityLogisticIndexes.map(
  index=>Number(positiveNetReturnProbabilities[index])
);
const profitabilityLogisticAllSelectedEligible=profitabilityLogisticSelectedProbabilities.every(
  probability=>probability>=MIN_POSITIVE_NET_RETURN_PROBABILITY
);
const selectedPositiveNetReturns=selectedSignalIndexes.map(index=>
  Number(rows[index].realized_return_pct)-netReturnBoundaryPct
);
const selectedPositiveCount=selectedPositiveNetReturns.filter(value=>value>0).length;
const positiveNetReturnGateDiagnostics={
  schema:positiveNetReturnGate.schema,
  status:'AVAILABLE',
  target:POSITIVE_NET_RETURN_TARGET,
  target_boundary_pct:netReturnBoundaryPct,
  round_trip_cost_bps:roundTripCostBps,
  minimum_probability:MIN_POSITIVE_NET_RETURN_PROBABILITY,
  probability_threshold_fixed_before_oof:true,
  row_count:rows.length,
  actual_positive_count:actualPositiveCount,
  actual_positive_rate_pct:100*actualPositiveCount/rows.length,
  predicted_positive_count:predictedPositiveCount,
  predicted_positive_precision_pct:predictedPositiveCount
    ?100*predictedPositiveTrue/predictedPositiveCount:null,
  brier:Number(positiveNetReturnBrier.toFixed(8)),
  log_loss:Number(positiveNetReturnLogLoss.toFixed(8)),
  eligible_rows:positiveNetReturnGate.eligible_rows,
  ineligible_rows:positiveNetReturnGate.ineligible_rows,
  selected_signal_count:selectedSignalIndexes.length,
  selected_positive_net_return_count:selectedPositiveCount,
  selected_signal_positive_net_return_precision_pct:selectedSignalIndexes.length
    ?100*selectedPositiveCount/selectedSignalIndexes.length:null,
  mean_selected_signal_net_return_after_cost_pct:selectedPositiveNetReturns.length
    ?Number((selectedPositiveNetReturns.reduce((sum,value)=>sum+value,0)/
      selectedPositiveNetReturns.length).toFixed(8)):null
};
const gates={
  positive_net_return_gate_evidence_complete:
    positiveNetReturnGate.eligible_rows>0&&
    Number.isFinite(positiveNetReturnGateDiagnostics.brier)&&
    Number.isFinite(positiveNetReturnGateDiagnostics.log_loss),
  execution_data_complete:complete,
  minimum_trade_count:Number(rankerMetrics.trade_count)>=20,
  win_rate_at_least_55:typeof rankerMetrics.win_rate_pct==='number'&&
    rankerMetrics.win_rate_pct>=55,
  positive_net_pnl:typeof rankerMetrics.net_pnl_pct==='number'&&
    rankerMetrics.net_pnl_pct>0,
  max_drawdown_at_most_8:typeof rankerMetrics.max_drawdown_pct==='number'&&
    rankerMetrics.max_drawdown_pct<=8,
  profitability_logistic_matched_comparator_all_selected_eligible:
    profitabilityLogisticAllSelectedEligible,
  paired_bootstrap_available:bootstrap.status==='AVAILABLE'&&
    pairedLogistic?.status==='AVAILABLE'&&
    pairedProfitabilityLogistic?.status==='AVAILABLE',
  paired_bootstrap_95pct_lower_bound_above_zero:
    pairedLogistic?.status==='AVAILABLE'&&
    Number(pairedLogistic.lower_95)>0&&
    pairedProfitabilityLogistic?.status==='AVAILABLE'&&
    Number(pairedProfitabilityLogistic.lower_95)>0,
  paired_bootstrap_probability_above_zero_at_least_95:
    pairedLogistic?.status==='AVAILABLE'&&
    Number(pairedLogistic.probability_above_zero)>=0.95&&
    pairedProfitabilityLogistic?.status==='AVAILABLE'&&
    Number(pairedProfitabilityLogistic.probability_above_zero)>=0.95,
  matched_candidate_signal_counts:
    logisticMatchedSelection.signal_count===rankerSelection.signal_count&&
    profitabilityLogisticMatchedSelection.signal_count===rankerSelection.signal_count&&
    bootstrap.status==='AVAILABLE'&&
    bootstrap.execution?.matched_comparator_trade_counts_by_decision_bucket===true
};
const report={
  schema:'RADARX_BUILD224_PAIRLOGIT_INNER_OOF_EXECUTION_AND_BOOTSTRAP_V1',
  status:'EVALUATED_DIAGNOSTIC_ONLY',
  evaluation_partition:'INNER_OOF_VALIDATION_ONLY',
  cohort_sha256:input.cohort_sha256,
  fold_ids:input.fold_ids,
  row_count:rows.length,
  utc_day_count:new Set(rows.map(row=>
    Math.floor(Number(row.at)/86_400_000)*86_400_000
  )).size,
  policy:{
    ranker:'PAIRLOGIT_RANKER',
    comparator:'LOGISTIC_AND_POSITIVE_RETURN_LOGISTIC_MATCHED',
    top_k_per_15m_group:1,
    fold_specific_train_only_thresholds:true,
    strict_frozen_score_floor:frozenSelectionScoreFloor,
    positive_net_return_gate:{
      schema:positiveNetReturnGate.schema,
      target:positiveNetReturnGate.target,
      minimum_probability:positiveNetReturnGate.minimum_probability,
      eligible_rows:positiveNetReturnGate.eligible_rows,
      ineligible_rows:positiveNetReturnGate.ineligible_rows,
      applied_before_top1:true,
      threshold_source:'FIXED_PREDECLARED_0_50_NOT_SELECTED_ON_OOF',
      model_source:'NESTED_TRAIN_ONLY_LOGISTIC_ON_REALIZED_NET_RETURN_GT_30_BPS'
    },
    round_trip_cost_bps:roundTripCostBps,
    max_concurrent_positions:NEURAL_CLOSURE_PORTFOLIO_POLICY.max_concurrent_positions,
    initial_equity:100,
    baseline_matches_ranker_signal_count_per_decision_bucket:true,
    both_logistic_controls_use_identical_positive_net_return_eligibility:true
  },
  ranker_metrics:rankerMetrics,
  logistic_matched_metrics:logisticMetrics,
  profitability_logistic_matched_metrics:profitabilityLogisticMetrics,
  profitability_logistic_matched_eligibility:{
    schema:gatedProfitabilityLogistic.schema,
    target:gatedProfitabilityLogistic.target,
    minimum_probability:gatedProfitabilityLogistic.minimum_probability,
    eligible_rows:gatedProfitabilityLogistic.eligible_rows,
    ineligible_rows:gatedProfitabilityLogistic.ineligible_rows,
    selected_signal_count:selectedProfitabilityLogisticIndexes.length,
    minimum_selected_probability:profitabilityLogisticSelectedProbabilities.length
      ?Math.min(...profitabilityLogisticSelectedProbabilities):null,
    all_selected_meet_fixed_probability_gate:profitabilityLogisticAllSelectedEligible
  },
  positive_net_return_gate_diagnostics:positiveNetReturnGateDiagnostics,
  paired_net_pnl_bootstrap:pairedLogistic,
  paired_vs_profitability_logistic_bootstrap:pairedProfitabilityLogistic,
  bootstrap_status:bootstrap.status,
  bootstrap,
  gates,
  profitability_gate_passed:Object.values(gates).every(Boolean),
  isolation:{
    model_parameters_refitted:false,
    thresholds_selected_on_oof:false,
    top_k_selected_on_oof:false,
    outer_validation_reused:false,
    holdout_rows_or_scores_used:false,
    bootstrap_used_for_parameter_selection:false,
    profitability_gate_threshold_selected_on_oof:false
  }
};
await writeFile(outputPath,JSON.stringify(report,null,2)+'\n');
process.stdout.write(JSON.stringify({
  status:report.status,
  rows:report.row_count,
  utc_days:report.utc_day_count,
  ranker_metrics:report.ranker_metrics,
  logistic_matched_metrics:report.logistic_matched_metrics,
  profitability_logistic_matched_metrics:report.profitability_logistic_matched_metrics,
  positive_net_return_gate_diagnostics:report.positive_net_return_gate_diagnostics,
  paired_net_pnl_bootstrap:report.paired_net_pnl_bootstrap,
  paired_vs_profitability_logistic_bootstrap:report.paired_vs_profitability_logistic_bootstrap,
  gates:report.gates,
  profitability_gate_passed:report.profitability_gate_passed
})+'\n');
