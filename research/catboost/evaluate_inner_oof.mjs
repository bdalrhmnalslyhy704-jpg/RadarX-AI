import {readFile,writeFile} from 'node:fs/promises';
import {
  bootstrapInnerOofUncertainty,
  topKThresholdSignals,
  topKMatchedCountSignals,
  simulateFirstTouchPaperPortfolio,
  NEURAL_CLOSURE_PORTFOLIO_POLICY
} from '../../phase2/core/neural-closure-contracts.mjs';

const [inputPath,outputPath]=process.argv.slice(2);
if(!inputPath||!outputPath)
  throw new Error('INNER_OOF_EVALUATOR_ARGUMENTS_REQUIRED');

const input=JSON.parse(await readFile(inputPath,'utf8'));
const rows=input.rows;
const logisticProbabilities=input.logistic_probabilities;
const logisticScores=input.logistic_rank_scores;
const rankerScores=input.pairlogit_ranker_scores;

if(input.schema!=='RADARX_BUILD224_INNER_OOF_EXECUTION_INPUT_V1'||
  !Array.isArray(rows)||!rows.length||
  !Array.isArray(logisticProbabilities)||logisticProbabilities.length!==rows.length||
  !Array.isArray(logisticScores)||logisticScores.length!==rows.length||
  !Array.isArray(rankerScores)||rankerScores.length!==rows.length)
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
const bootstrapRepetitions=Number(input.bootstrap_repetitions??1000);
if(!Number.isInteger(bootstrapRepetitions)||bootstrapRepetitions<100||bootstrapRepetitions>5000)
  throw new Error('INNER_OOF_BOOTSTRAP_REPETITIONS_INVALID');
const rankerSelection=topKThresholdSignals(
  rows,rankerScores,1,frozenSelectionScoreFloor
);
const logisticMatchedSelection=topKMatchedCountSignals(
  rows,logisticScores,rankerSelection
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

const bootstrap=bootstrapInnerOofUncertainty(rows,{
  LOGISTIC_REGRESSION:logisticProbabilities
},{
  executionScoresByPolicy:{
    PAIRLOGIT_RANKER:rankerScores,
    LOGISTIC_MATCHED:logisticScores
  },
  executionPolicyConfigurations:{
    PAIRLOGIT_RANKER:{minimum_score:frozenSelectionScoreFloor},
    LOGISTIC_MATCHED:{match_trade_counts_with:'PAIRLOGIT_RANKER'}
  },
  topKGrid,
  roundTripCostBps,
  repetitions:bootstrapRepetitions,
  blockLengthDays:3,
  seed:22429,
  maxConcurrentPositions:NEURAL_CLOSURE_PORTFOLIO_POLICY.max_concurrent_positions
});

const paired=bootstrap.status==='AVAILABLE'
  ?bootstrap.execution?.paired_strategy_differences?.['1']
    ?.PAIRLOGIT_RANKER_MINUS_LOGISTIC_MATCHED?.net_pnl_pct??null
  :null;
const complete=rankerMetrics.return_data_status==='COMPLETE'&&
  logisticMetrics.return_data_status==='COMPLETE';
const gates={
  execution_data_complete:complete,
  minimum_trade_count:Number(rankerMetrics.trade_count)>=20,
  win_rate_at_least_55:typeof rankerMetrics.win_rate_pct==='number'&&
    rankerMetrics.win_rate_pct>=55,
  positive_net_pnl:typeof rankerMetrics.net_pnl_pct==='number'&&
    rankerMetrics.net_pnl_pct>0,
  max_drawdown_at_most_8:typeof rankerMetrics.max_drawdown_pct==='number'&&
    rankerMetrics.max_drawdown_pct<=8,
  paired_bootstrap_available:bootstrap.status==='AVAILABLE'&&
    paired?.status==='AVAILABLE',
  paired_bootstrap_95pct_lower_bound_above_zero:
    paired?.status==='AVAILABLE'&&Number(paired.lower_95)>0,
  paired_bootstrap_probability_above_zero_at_least_95:
    paired?.status==='AVAILABLE'&&Number(paired.probability_above_zero)>=0.95,
  matched_candidate_signal_counts:
    logisticMatchedSelection.signal_count===rankerSelection.signal_count&&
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
    comparator:'LOGISTIC_MATCHED',
    top_k_per_15m_group:1,
    fold_specific_train_only_thresholds:true,
    strict_frozen_score_floor:frozenSelectionScoreFloor,
    round_trip_cost_bps:roundTripCostBps,
    max_concurrent_positions:NEURAL_CLOSURE_PORTFOLIO_POLICY.max_concurrent_positions,
    initial_equity:100,
    baseline_matches_ranker_signal_count_per_decision_bucket:true
  },
  ranker_metrics:rankerMetrics,
  logistic_matched_metrics:logisticMetrics,
  paired_net_pnl_bootstrap:paired,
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
    bootstrap_used_for_parameter_selection:false
  }
};
await writeFile(outputPath,JSON.stringify(report,null,2)+'\n');
process.stdout.write(JSON.stringify({
  status:report.status,
  rows:report.row_count,
  utc_days:report.utc_day_count,
  ranker_metrics:report.ranker_metrics,
  logistic_matched_metrics:report.logistic_matched_metrics,
  paired_net_pnl_bootstrap:report.paired_net_pnl_bootstrap,
  gates:report.gates,
  profitability_gate_passed:report.profitability_gate_passed
})+'\n');
