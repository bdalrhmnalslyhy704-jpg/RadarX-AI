import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const trainerUrl=new URL('../tools/train-neural-closure-models.mjs',import.meta.url);
const temporalTestUrl=new URL('./temporal-neural-brain.test.mjs',import.meta.url);
const lstmModuleUrl=new URL('../core/temporal-lstm-hybrid.mjs',import.meta.url);
const lstmTestUrl=new URL('./temporal-lstm-hybrid.test.mjs',import.meta.url);

test('fixed-cohort replay workflow downloads the exact validated dataset and verifies immutable identity',async()=>{
  const workflow=await readFile(new URL('../../.github/workflows/neural-closure-fixed-cohort-replay.yml',import.meta.url),'utf8');
  assert.match(workflow,/actions: read/);
  assert.match(workflow,/run-id: '44196188685'/);
  assert.match(workflow,/radarx-build224-neural-closure-dataset-039c9074fc21fa0ea303e360a6ea56d3a401a559/);
  assert.match(workflow,/path: artifacts\/neural-closure/);
  assert.match(workflow,/--input artifacts\/neural-closure\/dataset\.json/);
  assert.match(workflow,/--roundTripCostBps 30/);
  assert.match(workflow,/--minimumWinRatePct 55/);
  assert.match(workflow,/--maximumDrawdownPct 8/);
  assert.match(workflow,/f9923205db04e0356b0df078c138b8862987b42bbf81b7e329d29179392f8a77/);
  assert.match(workflow,/EXPECTED_ROW_COUNT: '32300'/);
  assert.match(workflow,/FIXED_COHORT_SHA_MISMATCH/);
  assert.match(workflow,/MODEL_SOURCE_SHA_MISMATCH/);
  assert.match(workflow,/cancel-in-progress: true/,
    'a newer push to the same branch must supersede an older full-cohort replay');
  assert.ok(workflow.includes('build224-neural-closure-fixed-cohort-replay-${{ github.head_ref || github.ref_name }}'),
    'the replay concurrency key must be normalized by branch name');
  assert.doesNotMatch(workflow,/^  pull_request:/m,
    'expensive full-cohort replay must not run on pull requests');
  assert.ok(workflow.includes('research/build224-tcn-lstm-return-head-normalization-20261121'),
    'the normalized execution-return-head challenger must trigger its exact fixed-cohort replay');
  assert.ok(workflow.includes('research/build224-temporal-logistic-cv-20261120'),
    'the tuned Logistic research branch must trigger the fixed-cohort replay');
  assert.match(workflow,/RADARX_BUILD224_OUTER_VALIDATION_SCIENTIFIC_DECISION_V1/);
  assert.match(workflow,/HOLDOUT_WAS_OPENED/);
  assert.match(workflow,/HOLDOUT_PREDICTION_ROWS_NOT_ZERO/);
  assert.match(workflow,/TUNED_LOGISTIC_CV_INCOMPLETE/);
  assert.ok(workflow.includes('scientific-decision.json'));
});

test('trainer emits a reproducible manifest and scores only outer validation while holdout remains locked',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  const contracts=await readFile(new URL('../core/neural-closure-contracts.mjs',import.meta.url),'utf8');
  assert.match(trainer,/holdout_access_status:'LOCKED_NOT_SCORED'/);
  assert.match(trainer,/holdout_metrics_read:false/);
  assert.ok(trainer.includes('const eventRows=args.hurdleInnerOnly?[]:[...split.validation];'));
  assert.match(trainer,/if\(!args\.hurdleInnerOnly\)\s*supports\.validation=assertMinimumClassSupport\('validation',split\.validation\)/);
  assert.match(trainer,/experiment_manifest:experimentManifest/);
  assert.ok(trainer.includes('experiment-manifest.json'));
  assert.ok(trainer.includes('node_version:process.version'));
  assert.ok(trainer.includes('command_line:process.argv.slice(2)'));
  assert.match(trainer,/predictions_generated:false/);
  assert.match(trainer,/rows_included_in_scored_predictions:0/);
  assert.ok(contracts.includes('const eventRows=holdoutOpeningProtocolStatus.passed'));
  assert.ok(contracts.includes('if(!holdoutOpeningProtocolStatus.passed)'));
  assert.ok(contracts.includes('HOLDOUT_LOCKED_PENDING_COMPLETE_RESEARCH_PROTOCOL'));
  assert.match(contracts,/probability_metric_stage:'RAW_UNCALIBRATED_MODEL_OUTPUTS'/);
  assert.match(contracts,/baseline_logistic_raw_brier:baselineValidationBrier/);
});

test('legacy fixed-SHA collector retains top-100 while prospective capture selects all eligible pairs',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  const collector=await readFile(new URL('../tools/build-neural-closure-dataset.mjs',import.meta.url),'utf8');
  const policy=await readFile(new URL('../core/neural-closure-data-builder.mjs',import.meta.url),'utf8');
  const workflow=await readFile(new URL('../../.github/workflows/neural-closure-data-collection.yml',import.meta.url),'utf8');
  const expandedReplayWorkflow=await readFile(new URL('../../.github/workflows/neural-closure-expanded-dataset-replay.yml',import.meta.url),'utf8');
  assert.match(collector,/maxSymbols:200,minSymbols:40/);
  assert.match(collector,/result\.maxSymbols>1000/);
  assert.match(collector,/VALIDATED_SYMBOL_COUNT_BELOW_MINIMUM/);
  assert.match(collector,/REJECTED_INCOMPLETE_RAW_ARCHIVE/);
  assert.match(collector,/REJECTED_LOW_VALID_EVENT_COVERAGE/);
  assert.match(collector,/rejection_reasons:symbolRejectedReasons/);
  assert.ok(collector.includes('`CURRENT_TOP_${args.maxSymbols}_CANDIDATE_PREFILTER_WITH_POINT_IN_TIME_HISTORICAL_24H_EVENT_GATE_V1`'),
    'the legacy path must retain an explicit dynamic Top-N cohort identity');
  assert.match(policy,/CURRENT_BINANCE_SPOT_24H_TICKER_TOP_100_AT_COLLECTION_TIME/);
  const universeHelper=await readFile(new URL('../core/neural-closure-universe.mjs',import.meta.url),'utf8');
  assert.match(universeHelper,/includeAllEligible/);
  assert.match(universeHelper,/ELIGIBLE_UNIVERSE_EXCEEDS_CONFIGURED_MAX_SYMBOLS/);
  assert.match(collector,/includeAllEligible:args\.includeAllEligible===true\|\|args\.prospectiveOnly===true/);
  assert.match(collector,/historicalEligibilityOnly:args\.includeAllEligible===true\|\|args\.prospectiveOnly===true/,
    'the all-eligible backfill must not filter on current 24h ticker volume');
  assert.match(collector,/allowLeadingGaps:true/,
    'verified listing-history gaps must not exclude a symbol from an otherwise complete backfill');
  assert.match(collector,/const firstProspectiveEligibleAt=firstProspectiveDecisionWithFullHistory/);
  assert.match(collector,/Math\.max\(60,Math\.ceil\(availableDecisionCount\*0\.10\)\)/);
  assert.match(collector,/NEURAL_RAW_ARCHIVE_BELOW_MILLION_CANDLE_FLOOR/);
  assert.match(collector,/historicallyIneligibleEvents\+\+;/,
    'the prospective collector must account for historical liquidity exclusions separately');
  const prospectiveWorkflow=await readFile(new URL('../../.github/workflows/neural-closure-prospective-cohort.yml',import.meta.url),'utf8');
  assert.ok(prospectiveWorkflow.includes('default: "500"'));
  assert.match(prospectiveWorkflow,/all_eligible_candidates_included!==true/);
  assert.match(trainer,/expectedUniverseSelection/);
  assert.match(trainer,/maximumCandidateSymbols>=10&&maximumCandidateSymbols<=1000/);
  assert.match(trainer,/expandedUniverseSelection/);
  assert.match(trainer,/legacyCandidateUniverseValid/);
  assert.match(trainer,/expandedCandidateUniverseValid/);
  assert.ok(trainer.includes('if(!validCandidateUniverse||'),
    'the trainer must accept either explicitly validated universe contract');
  assert.match(trainer,/all_eligible_candidates_included===true/);
  assert.match(trainer,/FAIL_CLOSED_NO_TOP_N_TRUNCATION/);
  assert.match(trainer,/current_24h_ticker_volume_is_diagnostic_only===true/);
  assert.match(trainer,/scope==='CURRENTLY_TRADING_BINANCE_SPOT_USDT_PAIRS_ONLY'/);
  assert.match(trainer,/new Set\(selectedSymbols\)\.size===selectedSymbols\.length/);
  assert.match(trainer,/symbolResultsAccounted&&includedSymbolCoverageValid/);
  assert.match(trainer,/includedSymbols\.every\(symbol=>selectedSymbolSet\.has\(symbol\)\)/);
  assert.doesNotMatch(trainer,/includedSymbols\.length===selectedSymbols\.length/);
  assert.match(trainer,/selected_candidate_count\)===selectedSymbols\.length/);
  assert.match(trainer,/Number\(candidatePrefilter\.maximum_symbols\)===maximumCandidateSymbols/);
  assert.match(trainer,/historicalMinimum<750_000/);
  assert.ok(workflow.includes('research/build224-neural-90pct-million-candle-retrain-20261213'));
  assert.ok(workflow.includes('timeout-minutes: 360'));
  assert.ok(expandedReplayWorkflow.includes('--epochs 36'));
  assert.ok(expandedReplayWorkflow.includes('--denseEpochs 150'));
  assert.ok(expandedReplayWorkflow.includes('--minimumWinRatePct 55'));
  assert.ok(workflow.includes("MAX_SYMBOLS: ${{ inputs.max_symbols || '1000' }}"),
    'push-triggered collection must use the documented all-eligible 1,000-symbol cap when no manual input is supplied');
  assert.ok(workflow.includes("default: '1000'"),
    'manual workflow dispatch must retain the documented 1,000-symbol safety cap');
  assert.ok(workflow.includes('--maxSymbols "$MAX_SYMBOLS"'),
    'the selected workflow universe must be passed to the collector');
});

test('expanded collector emits the exact candidate-universe contract required by the trainer',async()=>{
  const collector=await readFile(new URL('../tools/build-neural-closure-dataset.mjs',import.meta.url),'utf8');
  const trainer=await readFile(trainerUrl,'utf8');
  assert.ok(collector.includes('const allEligibleMode=args.includeAllEligible===true||args.prospectiveOnly===true;'));
  assert.ok(collector.includes('selection:allEligibleMode'));
  assert.ok(collector.includes('ALL_CURRENTLY_TRADING_BINANCE_SPOT_USDT_PAIRS_EXCLUDING_STABLE_AND_LEVERAGED_BASE_ASSETS_WITH_POINT_IN_TIME_HISTORICAL_24H_EVENT_GATE_V3'));
  assert.ok(collector.includes('CURRENT_EXCHANGE_INFO_SPOT_TRADING_USDT_STATUS_ONLY'));
  for(const field of [
    'exclusion_policy:',
    'current_24h_ticker_used_for_eligibility:',
    'current_24h_ticker_used_for_ordering:',
    'current_24h_ticker_volume_is_diagnostic_only:',
    'eligible_candidate_count:universe.eligible.length',
    'selected_candidate_count:universe.selected.length',
    'all_eligible_candidates_included:',
    "hard_cap_failure_mode:'FAIL_CLOSED_NO_TOP_N_TRUNCATION'"
  ]) assert.ok(collector.includes(field),'collector manifest field missing: '+field);
  assert.ok(trainer.includes("input.universe?.selection===expandedUniverseSelection"));
  assert.ok(trainer.includes('candidatePrefilter.all_eligible_candidates_included===true'));
  assert.ok(trainer.includes('input.universe?.hard_cap_failure_mode==='));
});

test('expanded trainer requires the deterministic symbol-day sampling provenance',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  assert.ok(trainer.includes("input.cohort_sampling?.schema==='RADARX_SYMBOL_DAY_STRATIFIED_4H_COHORT_SAMPLING_V1'"));
  assert.ok(trainer.includes('cohortSamplingValid=!expandedCandidateUniverseValid'));
  assert.ok(trainer.includes('cohort_sampling:input.cohort_sampling??null'));
  assert.ok(trainer.includes('page_fetch_concurrency:input.data_quality?.page_fetch_concurrency??null'));
  assert.ok(trainer.includes('!validCandidateUniverse||!cohortSamplingValid'));
});

test('fixed-SHA trainer refuses rows without exact point-in-time 96-bar liquidity evidence',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  assert.match(trainer,/POINT_IN_TIME_HISTORICAL_LIQUIDITY_POLICY_REQUIRED/);
  assert.match(trainer,/SUM_OF_96_CLOSED_15M_KLINE_QUOTE_VOLUME_AT_EACH_DECISION_CLOSE/);
  assert.match(trainer,/POINT_IN_TIME_HISTORICAL_LIQUIDITY_ROW_EVIDENCE_INVALID/);
  assert.match(trainer,/evidence\.no_future_candles_used===true/);
  assert.match(trainer,/evidence\.window_end_close_at\)===Number\(row\.at\)/);
  assert.match(trainer,/evidence\.window_evidence_sha256/);
  assert.match(trainer,/historical_delisted_asset_coverage!==false/);
});

test('fixed-SHA trainer opts into the separate regime-local TCN V11 attention challenger',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  assert.match(trainer,/predictTemporalAttentionResearchOutput/,
    'the trainer must use the dedicated V11 attention predictor');
  assert.match(trainer,/enableRegimeLocalTcnAttention:true/,
    'the four-hour fixed-SHA workflow must actually train attention specialists');
  assert.match(trainer,/regimeLocalTcnAttentionMaxTrainingSamples:32768/,
    'the V11 training budget must use the expanded 32,768-row research cap');
  assert.match(trainer,/TEMPORAL_ATTENTION_MODEL_ARCHITECTURE/,
    'the saved model identity must use the V11 attention architecture');
});

test('TCN V11 artifact is reloadable and its predictor consumes the persisted model state shape',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  assert.match(trainer,/schema:'RADARX_BUILD224_TCN_V11_ATTENTION_ARTIFACT_V1'/);
  assert.match(trainer,/regime,\{research_inference:attentionSpecialists\[regime\]\.research_inference\}/,
    'each serialized BTC regime must wrap research_inference exactly as the predictor expects');
  assert.match(trainer,/row\.temporal_sequence,v11State,\{allowDiagnostic:true\}/,
    'external scoring must exercise the same serialized state that is saved as the artifact');
  assert.match(trainer,/modelName:'TCN_V11'/);
  assert.match(trainer,/modelArtifactsByModel\.TCN_V11=attentionArtifact/);
  const temporalTests=await readFile(temporalTestUrl,'utf8');
  assert.match(temporalTests,/persistedArtifactProfile/,
    'the neural test suite must include a JSON serialization/reload round-trip');
  assert.match(temporalTests,/artifact reload must preserve the exact attention probability/);
});

test('TCN V11 inner qualification requires BOTH BTC risk regimes to pass inner validation and holdout',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  assert.match(trainer,/const expectedBtcRegimes=\['BTC_RISK_ON','BTC_RISK_OFF'\]/);
  assert.match(trainer,/expectedBtcRegimes\.every\(regime=>\{/);
  assert.match(trainer,/specialist\.validation_passed===true&&specialist\.holdout_passed===true/);
  assert.match(trainer,/isUsableTemporalAttentionResearchInferenceState\(state\)/);
  assert.match(trainer,/passed:attentionInnerQualified/);
  assert.match(trainer,/diagnostic_only:!attentionInnerQualified/);
});

test('fixed-SHA trainer exports V9 ordered-pyramid and V10 multiscale as separate benchmark families',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  assert.match(trainer,/enableRegimeLocalTcnPyramid:true/);
  assert.match(trainer,/enableRegimeLocalTcnMultiscale:true/);
  assert.match(trainer,/predictTemporalVariantResearchOutput/);
  assert.match(trainer,/family:'TCN_V9'/);
  assert.match(trainer,/family:'TCN_V10'/);
  assert.match(trainer,/expectedPooling:TEMPORAL_ORDERED_POOLING_MODE/);
  assert.match(trainer,/expectedPooling:TEMPORAL_MULTISCALE_POOLING_MODE/);
  assert.match(trainer,/modelName:family/);
  assert.match(trainer,/predictionsByModel\[family\]=scored\.rows/);
  assert.match(trainer,/bothRegimesSelected/);
  assert.match(trainer,/INNER_SELECTED_TCN_VARIANT_MEMBER/);
});

test('TCN V9 and V10 families are no longer silently left without fixed-SHA predictions',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  const families=await readFile(new URL('../core/neural-closure-contracts.mjs',import.meta.url),'utf8');
  assert.match(families,/'TCN_V9'/);
  assert.match(families,/'TCN_V10'/);
  assert.match(trainer,/exportTemporalPoolingVariant\(\{[\s\S]*?family:'TCN_V9'/);
  assert.match(trainer,/exportTemporalPoolingVariant\(\{[\s\S]*?family:'TCN_V10'/);
});

test('fixed-SHA trainer maps TCN-LSTM to the exact 4h first-touch target on split.train only',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  assert.match(trainer,/TCN_LSTM_HYBRID_SCHEMA/);
  assert.match(trainer,/const lstmRows=split\.train\.map/);
  assert.match(trainer,/sequence:row\.temporal_sequence/);
  assert.match(trainer,/target:row\.target/);
  assert.match(trainer,/const executionEvidenceById=new Map\(split\.train\.map/);
  assert.match(trainer,/const selectionRowsWithExecutionEvidence=selectionRows\.map/);
  assert.match(trainer,/first_touch:row\.first_touch/);
  assert.match(trainer,/execution_return_contract:row\.execution_return_contract/);
  assert.match(trainer,/max_adverse_excursion_pct:row\.max_adverse_excursion_pct/);
  assert.match(trainer,/max_favorable_excursion_pct:row\.max_favorable_excursion_pct/);
  assert.match(trainer,/selectTcnLstmHybridHyperparameters\(\s*trainingRowsWithExecutionEvidence,selectionRowsWithExecutionEvidence/);
  assert.match(trainer,/resolved_at:row\.resolved_at/);
  assert.match(trainer,/const lstmHorizonMs=NEURAL_CLOSURE_HORIZON_MS/);
  assert.match(trainer,/splitFourHourTcnLstmTrainingRows\(/);
  assert.match(trainer,/validationRowsForLstm=split\.validation\.map/);
  assert.match(trainer,/internalSplit\.status==='READY'/);
  assert.match(trainer,/selectTcnLstmHybridHyperparameters\(\s*trainingRowsWithExecutionEvidence,selectionRowsWithExecutionEvidence/);
  assert.match(trainer,/fitTcnLstmHybridCalibration\(\s*calibrationRows/);
  assert.match(trainer,/predictTcnLstmHybridCalibratedProbability/);
  const lstmModule=await readFile(lstmModuleUrl,'utf8');
  assert.match(lstmModule,/export function summarizeTcnLstmSelectionReturns/);
  assert.match(lstmModule,/return_selection_diagnostics:returnDiagnostics/);
  assert.match(lstmModule,/cross_sectional_rank_diagnostics:crossSectionalRankDiagnostics/);
  assert.match(lstmModule,/topKProbabilitySignals\(rows,baselineProbabilities,topK\)/);
  assert.match(lstmModule,/simulateFirstTouchPaperPortfolio\(\s*rows,modelMask\.probabilities/);
  assert.match(lstmModule,/model_minus_logistic/);
  assert.match(lstmModule,/baselineProbabilities:baselinePredictions/);
  assert.match(trainer,/roundTripCostBps:args\.roundTripCostBps/);
  assert.match(trainer,/minimumReturnTrades:20/);
  assert.match(trainer,/minimumReturnWinRatePct:55/);
  assert.match(lstmModule,/const \{realized_return_pct,\.\.\.fitRow\}=row/,
    'realized outcomes must be stripped before the Logistic anchor and neural optimizer fit');
  assert.match(lstmModule,/affects_candidate_ranking:false/);
  assert.match(lstmModule,/affects_acceptance_gates:false/);
  assert.match(lstmModule,/export function splitFourHourTcnLstmTrainingRows/);
  assert.match(lstmModule,/external_validation_labels_read:false/);
  assert.match(lstmModule,/OUTER_TRAINING_LABELS_OVERLAP_EXTERNAL_VALIDATION/);
  const lstmTests=await readFile(lstmTestUrl,'utf8');
  assert.match(lstmTests,/four-hour TCN-LSTM splitter keeps fit, selection and calibration inside outer train/);
  assert.match(lstmTests,/four-hour TCN-LSTM splitter rejects non-four-hour labels/);
  assert.match(trainer,/modelName:'TCN_LSTM_HYBRID'/);
  assert.match(trainer,/modelArtifactsByModel\.TCN_LSTM_HYBRID=artifact/);
  assert.match(trainer,/predictionsByModel\.TCN_LSTM_HYBRID=scored\.rows/);
  assert.doesNotMatch(trainer,/benchmarkTcnLstmHybridChronological/,
    'the legacy 24h-only benchmark must not be used for the 4h first-touch cohort');
});

test('fixed-SHA trainer keeps failed-inner TCN-LSTM diagnostic fits out of outer validation',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  const recurrent=await readFile(lstmModuleUrl,'utf8');
  assert.match(recurrent,/diagnostic_fit: passed \? null : winner\.fit/,
    'the selector may retain a diagnostic fit for inner audit only');
  assert.match(trainer,/const selectedFit=selection\.selected_fit\?\?selection\.diagnostic_fit\?\?null/);
  assert.match(trainer,/const innerQualified=selection\.status==='INNER_SELECTION_QUALIFIED_RESEARCH_ONLY'[\s\S]*?calibrator\.fitted===true/);
  assert.match(trainer,/if\(!args\.hurdleInnerOnly&&innerQualified&&selectedFit!==null&&calibrator\.fitted===true\)/,
    'the legacy TCN outer-scored artifact still requires full inner qualification and calibration');
  assert.match(trainer,/if\(hurdleHeadsAvailable\)[\s\S]*?createHurdleV2Artifact\([\s\S]*?writeHurdleV2ArtifactAtomic\(/,
    'the dual-head Hurdle V2 diagnostic artifact must export independently of the scientific gate');
  assert.match(recurrent,/const stageTwoCandidates=stageOneQualified\.slice\(\)/,
    'the best diagnostic fit must receive train-only Hurdle heads when stage one abstains');
  assert.match(trainer,/passed:innerQualified/);
  assert.match(trainer,/inner_selection_qualified:innerQualified/);
  assert.match(trainer,/diagnostic_only:!innerQualified/);
  assert.match(trainer,/INNER_BEST_DIAGNOSTIC_ONLY/);
  assert.match(trainer,/INNER_SELECTION_NOT_QUALIFIED_OUTER_VALIDATION_NOT_OPENED/);
  assert.match(trainer,/outer_validation_opened:false/);
  assert.match(trainer,/requiredImprovement:0\.00025/);
  assert.doesNotMatch(trainer,/qualificationByModel\.TCN_LSTM_HYBRID=\{\s*passed:true/,
    'trainer must never force-pass a diagnostic-only LSTM');
});

test('TCN-LSTM qualification is inner-only and leaves outer acceptance to the shared Brier benchmark',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  assert.match(trainer,/requiredImprovement:0\.00025/);
  assert.match(trainer,/passed:innerQualified/);
  assert.match(trainer,/diagnostic_only:!innerQualified/);
  assert.match(trainer,/probability_ready:false,live_eligibility_ready:false/);
  assert.match(trainer,/runNeuralClosureBenchmark\(\{[\s\S]*qualificationByModel/);
  const contract=await readFile(new URL('../core/neural-closure-contracts.mjs',import.meta.url),'utf8');
  assert.match(contract,/'TCN_LSTM_HYBRID'/);
});

test('regime-local TCN families use a smaller inner discovery margin but retain the strict 0.003 outer promotion gate',async()=>{
  const neural=await readFile(new URL('../core/temporal-neural-brain.mjs',import.meta.url),'utf8');
  const trainer=await readFile(trainerUrl,'utf8');
  assert.match(neural,/TEMPORAL_TCN_INNER_SELECTION_BRIER_MARGIN = 0\.00025/);
  assert.equal((neural.match(/innerSelectionMargin:requiredInnerSelectionMargin/g)||[]).length,5,
    'base regime-local TCN, V9, V10, V11 and pooled fallback must share the same explicit discovery margin');
  assert.match(neural,/const qualified=candidates\.filter\([\s\S]*?requiredInnerSelectionMargin\)/);
  assert.match(neural,/const validationPassed=Boolean\([\s\S]*?outerPromotionMargin\)/);
  assert.match(neural,/const holdoutPassed=Boolean\([\s\S]*?outerPromotionMargin\)/);
  assert.match(neural,/required_inner_selection_brier_margin:requiredInnerSelectionMargin/);
  assert.match(neural,/required_outer_validation_brier_margin:outerPromotionMargin/);
  assert.match(neural,/holdout_comparison:\{\s*required_brier_margin:outerPromotionMargin/);
  assert.match(trainer,/inner_selection_required_brier_margin:temporalProfile\?\.inner_selection_required_brier_margin\?\?null/);
  assert.match(trainer,/outer_validation_required_brier_margin:temporalProfile\?\.outer_validation_required_brier_margin\?\?null/);
  assert.match(trainer,/required_inner_selection_brier_margin:specialist\.required_inner_selection_brier_margin\?\?null/);
  assert.match(trainer,/required_outer_validation_brier_margin:specialist\.required_outer_validation_brier_margin\?\?null/);
  assert.match(neural,/holdout_comparison:\{\s*required_brier_margin:outerPromotionMargin/);
  // Candidate discovery only nominates. The independent benchmark still uses
  // the predeclared promotion margin and all risk gates; no holdout is unlocked
  // by this smaller inner selection threshold.
  const contract=await readFile(new URL('../core/neural-closure-contracts.mjs',import.meta.url),'utf8');
  assert.match(contract,/requiredBrierImprovement=NEURAL_CLOSURE_BRIER_MARGIN/);
  assert.match(contract,/minimumTrades=20/);
  assert.match(contract,/minimumWinRatePct=55/);
  assert.match(contract,/maximumDrawdownPct=8/);
  assert.match(contract,/roundTripCostBps=30/);
});

test('V9-V11 artifacts include a strictly qualified all-regime fallback for missing BTC specialists',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  const neural=await readFile(new URL('../core/temporal-neural-brain.mjs',import.meta.url),'utf8');
  assert.match(neural,/const pooledAcrossRegimes=regime==='ALL_REGIMES'/);
  assert.match(neural,/filter\(row=>pooledAcrossRegimes\|\|regimeOfSequence/);
  assert.match(neural,/pooled_fallback:pooledTcnPyramidFallback/);
  assert.match(neural,/pooled_fallback:pooledTcnMultiscaleFallback/);
  assert.match(neural,/pooled_fallback:pooledTcnAttentionFallback/);
  assert.match(neural,/profile\?\.pooled_fallback\?\.research_inference/);
  assert.match(trainer,/const pooledFallbackQualified=pooledFallback\.selection_passed===true&&/);
  assert.match(trainer,/pooledFallback\.validation_passed===true&&pooledFallback\.holdout_passed===true/);
  assert.match(trainer,/const attentionPooledQualified=attentionPooledFallback\.selection_passed===true&&/);
  assert.match(trainer,/pooled_fallback:pooledStateUsable\?\{research_inference:pooledState\}:null/);
  assert.match(trainer,/pooled_fallback:attentionPooledStateUsable\?\{research_inference:attentionPooledState\}:null/);
  assert.match(trainer,/auditTemporalAttentionResearchInferenceCoverage\(/);
  assert.match(trainer,/auditTemporalVariantResearchInferenceCoverage\(/);
  assert.match(trainer,/isUsableTemporalAttentionResearchInferenceState\(state\)/);
  assert.match(trainer,/isUsableTemporalVariantResearchInferenceState\(state,\{\s*expectedPoolingMode:expectedPooling\s*\}\)/);
  assert.match(trainer,/const missingRegimes=variantCoverage\.missing_regimes/);
  assert.match(trainer,/if\(\(inferenceRegimes\.length===0&&!pooledStateUsable\)\|\|missingRegimes\.length>0\)/);
  assert.match(neural,/isUsableTemporalAttentionResearchInferenceState/);
  assert.match(neural,/isUsableTemporalVariantResearchInferenceState/);
  assert.match(trainer,/qualificationPassed=bothRegimesSelected\|\|pooledFallbackQualified/);
  assert.match(trainer,/POOLED_ALL_REGIMES_FALLBACK_PASSED_VALIDATION_AND_HOLDOUT/);
  assert.match(trainer,/diagnostic_only:!qualificationPassed/);
});

test('TCN V8 failure paths and V11 output keys remain isolated',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  assert.match(trainer,/auditTemporalResearchInferenceCoverage\(/);
  assert.match(trainer,/v8Coverage\.complete/);
  assert.match(trainer,/TCN_V8_MISSING_REGIME_INFERENCE_STATE/);
  assert.match(trainer,/inference_coverage_complete:v8Coverage\.complete/);
  assert.match(trainer,/modelName:'TCN_V8'/);
  assert.match(trainer,/unavailable\.TCN_V8=/);
  assert.match(trainer,/regime_specialists:Object\.fromEntries\(Object\.entries\(\s*temporalProfile\?\.regime_specialists\?\?/,
    'V8 report diagnostics must source selection scores from the public temporal profile, not persisted inference state');
  assert.match(trainer,/selection_scores:specialist\.member_selection_scores\?\?\[\]/);
  assert.match(trainer,/selection_logistic_brier:specialist\.member_selection_logistic_brier\?\?null/);
  assert.match(trainer,/shared_selection_logistic_brier:temporalProfile\?\.shared_model_selection_logistic_brier\?\?null/);
  assert.match(trainer,/shared_selection_passed:temporalProfile\?\.shared_model_selection_passed===true/);
  assert.match(trainer,/selection_qualified_candidate_count:specialist\.member_selection_qualified_candidates\?\?0/);
  assert.match(trainer,/selection_samples:specialist\.local_selection_samples\?\?0/);
  assert.match(trainer,/shared_member_selection_samples:specialist\.shared_member_selection_samples\?\?specialist\.member_selection_samples\?\?0/);
  assert.match(trainer,/calibration_samples:specialist\.local_calibration_samples\?\?0/);
  assert.match(trainer,/shared_calibration_samples:specialist\.shared_calibration_samples\?\?specialist\.calibration_samples\?\?0/);
  assert.doesNotMatch(trainer,/regime_specialists:Object\.fromEntries\(Object\.entries\(\s*temporalProfile\?\._research_fit\?\.specialists_by_regime/,
    'persisted inference state must not be treated as the candidate-score audit record');
  assert.match(trainer,/modelName:'TCN_V11'/);
  assert.match(trainer,/unavailable\.TCN_V11=/);
  assert.doesNotMatch(trainer,/unavailable\.TCN_V11=\{\s*reason:scored\.reason,\s*diagnostic_regimes:training\.model_internal_diagnostics\.TCN_V8/);
});


test('fixed-SHA summary exposes disjoint threshold-selection and outer-validation risk evidence',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  const temporal=await readFile(lstmModuleUrl,'utf8');
  assert.match(trainer,/validation:model\.validation\?\{/,
    'the report must retain the complete validation evidence object');
  assert.match(trainer,/probability_stage_diagnostics:\s*model\.validation\?\.probability_stage_diagnostics\?\?null/,
    'the console and model-comparison summary must expose the full staged calibration diagnostics');
  assert.match(trainer,/maxTrainingSamples:32768/,
    'the TCN-LSTM research ablation must use the existing supported 6144-row training budget');
  assert.match(trainer,/max_training_samples:32768/,
    'the reported TCN-LSTM training budget must match the actual trainer configuration');
  assert.match(temporal,/RADARX_TCN_LSTM_EXECUTION_HEAD_POOLED_SCORE_GATED_BY_MATCHED_FULL_SEQUENCE_LOGISTIC_CV_OOF_CLASSIFIER_AND_INDEPENDENT_RANK_SCORE_V8/,
    'the active execution head must include the purged temporal-CV Logistic score plus neural classifier and ranking scores');
  assert.match(temporal,/LOGIT_CONTEXT_AUGMENTED/,
    'the score-conditioned head must be the default execution path');
  assert.match(temporal,/pooled_latent_'\+index/,
    'score conditioning must expose pooled-channel multiplicative interactions');
  assert.match(temporal,/x_logistic_anchor_score/,
    'each pooled channel must be gated by the TCN-internal Logistic anchor');
  assert.match(temporal,/x_temporal_logistic_cv_score/,
    'each pooled channel must also be gated by the separate purged temporal-CV Logistic score');
  assert.match(temporal,/TCN_LSTM_EXECUTION_HEAD_EXTERNAL_LOGISTIC_SCORE_REQUIRED/,
    'contextual inference must not silently omit the external temporal Logistic score');
  assert.match(temporal,/external_logistic_logit/,
    'the same external temporal Logistic logit must be used by fitting and inference');
  assert.match(temporal,/x_neural_classifier_score/,
    'each pooled channel must be gated by the neural classifier score');
  assert.match(temporal,/x_independent_return_rank_score/,
    'each pooled channel must also receive the train-only independent raw ranking score');
  assert.match(temporal,/POOLED_ONLY/,
    'the pooled-only head must be retained as a matched ablation control');
  assert.match(temporal,/rankingScoreAdjustmentGrid:\[0,0\.5,1,2,4\]/,
    'the contextual execution policy must select its rank-score adjustment on inner data only');
  assert.match(temporal,/normalized_independent_return_rank_score/,
    'the independent rank score must remain separate from classifier probabilities');
  assert.match(temporal,/execution_ranking_score_adjustment_weight/,
    'the selected rank adjustment must be frozen into inference and output provenance');
  assert.match(temporal,/rankingScoreAdjustmentGrid:\[0,0\.5,1,2,4\]/);
  assert.match(temporal,/minimumPositiveNetReturnProbabilityGrid:\[0,0\.45,0\.50,0\.55,0\.60\]/);
  assert.match(temporal,/execution_minimum_positive_net_return_probability/);
  assert.match(trainer,/minimumPositiveNetReturnProbabilities:contextPositiveProbabilityThresholds/);
  assert.match(trainer,/minimum_positive_net_return_probability:contextPositiveProbabilityThresholds\[0\]/);
  assert.match(trainer,/execution_minimum_positive_net_return_probability/);
    const externalContracts=await readFile(new URL('../core/neural-closure-contracts.mjs',import.meta.url),'utf8');
  assert.match(externalContracts,/EXTERNAL_EXECUTION_POSITIVE_RETURN_PROBABILITY_THRESHOLD_NOT_FROZEN/);
  assert.match(temporal,/Number\(rankAdjustmentWeight\)\*normalizedRank/);
  assert.match(temporal,/baseRiskAdjustedScores\[index\]>0/,
    'rank adjustment must never make a non-positive base expected return eligible');
  assert.match(temporal,/riskPenaltyWeightGrid=\[0\.01,0\.025,0\.05,0\.1/,
    'inner risk policy must test lower positive downside penalties');
  assert.match(trainer,/baseRiskAdjustedScores:contextBaseScores/);
  assert.match(trainer,/rankingScoreAdjustmentWeights:contextRankWeights/);
  assert.match(trainer,/baseRiskAdjustedScores:pooledBaseScores/);
  assert.match(trainer,/baseRiskAdjustedScoresByPolicy/,
    'outer bootstrap must use the same positive base-return gate');
  assert.match(externalContracts,/baseGateEnabled/,
    'outer execution scoring must enforce the independent positive base-return gate');
  assert.match(temporal,/rank_adjusted_execution_selection_score/,
    'outer validation must receive the frozen rank-adjusted ordering score');
  assert.match(temporal,/execution_ranking_score_adjustment_weight/);
  assert.match(trainer,/execution_risk_score_semantics:[\s\S]{0,600}RANK_ADJUSTMENT_ONLY_SORTS_ELIGIBLE_CANDIDATES_V2/,
    'the exported TCN-LSTM artifact must describe the exact frozen rank-adjusted execution score');
  assert.match(temporal,/execution_head_context_ablation\?\.passed===true/,
    'inner qualification must require a matched execution-head ablation pass');
  assert.match(temporal,/splitTcnLstmTrainingRowsForExecutionHead/,
    'the execution regression heads must use a purged later training-only block');
  assert.match(temporal,/externalLogisticExecutionContextProvider/,
    'the recurrent candidate selector must receive the train-only external Logistic score provider');
  assert.match(temporal,/PRE_EXECUTION_HEAD_TRAINING_ROWS_ONLY/,
    'the external Logistic fit boundary must end before execution-head score rows');
  assert.match(temporal,/predictions_are_out_of_sample_for_scoring_rows:true/,
    'the external Logistic context must attest to out-of-sample score generation');
  assert.match(temporal,/TCN_LSTM_EXECUTION_HEAD_TRAINING_PURGE_VIOLATION/,
    'encoder and execution-head training rows must satisfy a strict forward-label purge');
  assert.match(temporal,/fitTcnLstmExecutionRegressionHeads\(\s*executionHeadRowsWithLogisticContext,executionHeadRowsWithLogisticContext,\s*item\.fit\.model,anchor/,
    'execution-head latent features must be fitted only after the dual inner gate on a later purged block');
  assert.match(temporal,/const stageOneQualified=evaluated\.filter/,
    'execution heads must be skipped for candidates that fail inner Brier or independent ranking');
  assert.match(temporal,/item\.brier_improvement>requiredImprovement/);
  assert.match(temporal,/item\.pairwise_ranking_improvement>0/);
  assert.match(temporal,/accuracy>50&&finite\(logisticAccuracy\)&&\s*accuracy>logisticAccuracy/,
    'independent ranking must beat chance and the matched Logistic accuracy');
  assert.match(temporal,/rankHead\.weight_l2_norm>1e-8/,
    'a constant zero-weight rank head must not pass qualification');
  assert.match(temporal,/representation_out_of_sample:true/,
    'the fitted execution head must attest to out-of-sample representations');
  assert.match(temporal,/fitHurdleReturnHead/,
    'a train-only hurdle return estimator must be fitted as a challenger');
  assert.match(temporal,/HURDLE_EXPECTED_VALUE/,
    'pointwise and hurdle return estimates must be compared during inner selection');
  assert.match(temporal,/selected_return_estimator/,
    'the selected return estimator must be frozen before outer validation');
  assert.match(trainer,/pooledOnlyExpectedNetReturnPct/,
    'the pooled-only outer comparator must use its own inner-selected return estimator');
  assert.match(trainer,/TCN_LSTM_EXECUTION_HEAD_INPUT_FEATURE_SCHEMA/,
    'the report must publish the exact execution-head schema exported by the inference module');
  assert.match(trainer,/execution_head_input_feature_schema:\s*TCN_LSTM_EXECUTION_HEAD_INPUT_FEATURE_SCHEMA/,
    'the public artifact contract must reference the same schema used by model fitting and inference');
  assert.doesNotMatch(trainer,/RANKER_V5/,
    'the report must not mislabel the active independent rank-score V6 features as V5');
  assert.match(temporal,/RECENCY_WEIGHTED_COMPLETE_15M_DECISION_BUCKETS_V1/,
    'the recurrent fit budget must cover full inner-training chronology in complete decision buckets');
  assert.match(trainer,/training_sample_selection:selection\.training_sample_selection\?\?null/,
    'the public benchmark must expose recurrent training-sample selection provenance');
  assert.match(trainer,/threshold_selection_sample_count:model\.validation\.threshold_selection_sample_count\?\?0/);
  assert.match(trainer,/threshold_selection_probability_distribution:\s*model\.validation\.threshold_selection_probability_distribution\?\?null/);
  assert.match(trainer,/outer_validation_probability_distribution:\s*model\.validation\.outer_validation_probability_distribution\?\?null/);
  assert.match(trainer,/chronological_stability_diagnostics:\s*model\.validation\.chronological_stability_diagnostics\?\?null/,
    'the benchmark report must retain chronological stability diagnostics');
  assert.match(trainer,/expanded_threshold_window_counterfactual:\s*model\.validation\.expanded_threshold_window_counterfactual\?\?null/,
    'the report must preserve the independent expanded-window counterfactual');
  assert.match(trainer,/threshold_selection:model\.validation\.threshold_selection\?\?null/);
  assert.match(trainer,/selected_threshold:model\.validation\.selected_threshold\?\?null/);
  assert.match(trainer,/threshold_selection_gates:model\.validation\.threshold_selection_gates\?\?null/);
  assert.match(trainer,/threshold_trials:model\.validation\.threshold_trials\?\?\[\]/);
  assert.match(trainer,/validation_threshold_metrics:model\.validation\.validation_threshold_metrics\?\?null/);
  assert.match(trainer,/validation_threshold_risk_gates:model\.validation\.validation_threshold_risk_gates\?\?null/);
  assert.match(trainer,/outer_validation_gate:model\.validation\.outer_validation_gate\?\?null/,
    'the exact reason for a holdout lock must be visible in the artifact summary');
  assert.match(trainer,/holdout_lock_reason:model\.holdout\?\.reason\?\?null/);
  assert.match(trainer,/regime_specialists:Object\.fromEntries\(Object\.entries\(specialists\)/,
    'each V9/V10 BTC regime must expose its selection and Logistic comparison scores');
  assert.match(trainer,/candidate_residual_scores:specialist\.member_selection_scores\?\?\[\]/,
    'the residual-scale search must be auditable per BTC regime');
  assert.match(trainer,/regime_specialists:Object\.fromEntries\(Object\.entries\(attentionSpecialists\)/,
    'TCN V11 must expose the same per-regime selection diagnostics');
  assert.match(trainer,/inner_diagnostics:training\.model_internal_diagnostics\?\?\{\}/,
    'workflow logs must expose the detailed internal diagnostics needed to audit failed candidate selection');
  assert.match(trainer,/pooled_fallback_diagnostics:\{/,
    'pooled TCN fallback scores must remain visible even when no inference state was selected');
  assert.match(trainer,/candidate_residual_scores:pooledFallback\.member_selection_scores\?\?\[\]/);
  assert.match(trainer,/candidate_residual_scores:attentionPooledFallback\.member_selection_scores\?\?\[\]/);
});


test('fixed-SHA temporal challengers use extended train-only epoch budgets without relaxing validation gates',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  const workflow=await readFile(new URL('../../.github/workflows/neural-closure-rebenchmark.yml',import.meta.url),'utf8');
  const temporal=await readFile(new URL('../core/temporal-neural-brain.mjs',import.meta.url),'utf8');
  const recurrent=await readFile(lstmModuleUrl,'utf8');
  const closure=await readFile(new URL('../core/neural-closure-contracts.mjs',import.meta.url),'utf8');

  // Three TCN seeds now request 18/24/36 epochs (75% / 100% / 150%
  // profiles from the 36-epoch base) inside the immutable outer training
  // block. Train-only checkpointing is unchanged; selection remains separate.
  assert.match(trainer,/regimeLocalTcnPyramidEpochs:Math\.max\(18,Math\.min\(36,args\.epochs\)\)/);
  assert.match(trainer,/regimeLocalTcnMultiscaleEpochs:Math\.max\(18,Math\.min\(36,args\.epochs\)\)/);
  assert.match(trainer,/regimeLocalTcnAttentionEpochs:Math\.max\(18,Math\.min\(36,args\.epochs\)\)/);
  assert.match(workflow,/--epochs 24/);
  assert.match(workflow,/timeout-minutes: 90/);
  assert.match(trainer,/args\.epochs>36/);
  assert.match(trainer,/TEMPORAL_EPOCHS_MUST_BE_1_TO_36/);
  assert.match(trainer,/epochs:24,learningRate:0\.0015,l2:0\.001,[\s\S]*?objectiveMode:'BINARY_CROSS_ENTROPY',[\s\S]*?targetDefinition:NEURAL_CLOSURE_TARGET_DEFINITION/);
  assert.match(temporal,/monitor:'TRAINING_BLOCK_OBJECTIVE_ONLY'/);
  assert.match(temporal,/validation_or_holdout_used:false/);
  assert.match(temporal,/const effectiveEpochs=Math\.max\(1,Math\.min\(180/);
  assert.match(temporal,/epochs:Math\.max\(1,Math\.min\(36,Math\.trunc\(Number\(epochs\)\|\|6\)\)\)/,
    'the regime-local trainer must not clip the expanded 36-epoch base schedule');
  assert.match(temporal,/Math\.ceil\(baseEpochs\*1\.5\)/,
    'the third ensemble member must retain the 1.5x epoch profile');

  // The fixed-SHA replay showed shared classifier-ranking gradients
  // improved pairwise loss but degraded Brier. The next grid keeps classifier
  // training Brier-only, starts from zero residual, and sweeps regularization
  // plus locked temporal dropout while the independent rank sidecar stays active.
  for(const name of [
    '4H_BRIER_RESIDUAL_BASE_LR0015_L2_0005_D000_E16','4H_BRIER_REG_LR0015_L2_005_D005_E16','4H_BRIER_REG_LR0010_L2_010_D010_E14','4H_BRIER_REG_LR00075_L2_020_D010_E14',
    '4H_BRIER_REG_LR0010_L2_050_D015_E12','4H_BRIER_REG_LR0015_L2_020_D020_E12','4H_BRIER_REG_LR0020_L2_010_D015_E12','4H_BRIER_REG_LR00075_L2_050_D020_E12'
  ]) assert.ok(trainer.includes(name),'missing Brier generalization candidate '+name);
  assert.ok(trainer.includes("objective:'BRIER',rankingWeight:0"));
  assert.ok(trainer.includes("l2:0.05,dropout:0.15"));
  assert.ok(trainer.includes("l2:0.05,dropout:0.20"));
  assert.ok(recurrent.includes("outputWeights: Array(hidden).fill(0)"),
    'the residual classifier must start exactly at its frozen Logistic anchor');
  assert.match(recurrent,/config\.epochs\s*>\s*30/);
  assert.match(recurrent,/deriveTrainingClassWeights\(rows\.map\(row=>row\.target\)\)/);
  assert.match(recurrent,/FOCAL_ASYMMETRIC_BRIER/);
  assert.match(recurrent,/loss_objective:objective/);
  assert.match(trainer,/requiredImprovement:0\.00025/);
  assert.match(temporal,/export const TEMPORAL_BRIER_SUPERIORITY_MARGIN = 0\.003/);
  assert.match(closure,/export const NEURAL_CLOSURE_BRIER_MARGIN = 0\.003/);
  assert.match(trainer,/validation_or_holdout_rows_seen_by_fit:0/);
});


test('TCN-LSTM classifier Brier and independent ranking sweep stay within the selector cap',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  const recurrent=await readFile(lstmModuleUrl,'utf8');
  const candidateBlock=trainer.match(/candidates:\[([\s\S]*?)\n\s+\]\n\s+\}\);/);
  assert.ok(candidateBlock,'TCN-LSTM candidate grid must be discoverable');
  const candidateNames=[...candidateBlock[1].matchAll(/name:'([^']+)'/g)]
    .map(match=>match[1]);
  assert.equal(candidateNames.length,8,'grid must stay within the selector hard cap');
  assert.deepEqual(candidateNames,[
    '4H_BRIER_RESIDUAL_BASE_LR0015_L2_0005_D000_E16','4H_BRIER_REG_LR0015_L2_005_D005_E16','4H_BRIER_REG_LR0010_L2_010_D010_E14','4H_BRIER_REG_LR00075_L2_020_D010_E14',
    '4H_BRIER_REG_LR0010_L2_050_D015_E12','4H_BRIER_REG_LR0015_L2_020_D020_E12','4H_BRIER_REG_LR0020_L2_010_D015_E12','4H_BRIER_REG_LR00075_L2_050_D020_E12'
  ]);
  assert.equal((candidateBlock[1].match(/objective:'BRIER',rankingWeight:0/g)||[]).length,8,
    'all eight candidates must train the probability head with pure Brier loss');
  assert.doesNotMatch(candidateBlock[1],/rankingWeight:(?:0\.[1-9]|[1-9])/,
    'shared return-ranking gradients must not contaminate this Brier generalization sweep');
  assert.match(trainer,/rankingPairsPerTimestamp:32/,
    'the independent return-ranker must use the configured stratified 32-pair budget per decision');
  assert.match(trainer,/rankingHeadLearningRateGrid:\[0\.002,0\.0025,0\.003,0\.004,0\.005,0\.006,0\.0065,0\.007,0\.008\]/,
    'production must explicitly pass the focused low-rate grid; null silently selects the legacy 5-rate grid');
  assert.match(trainer,/rankingHeadL2Grid:\[0\.75,1,1\.25,1\.5\]/,
    'production must explicitly pin the intended ranker regularization grid');
  assert.match(trainer,/rankingHeadTemporalBlockCounts:\[3,4,6,8\]/,
    'production must explicitly pin the intended temporal-resolution grid');
  assert.match(trainer,/rankingValidationFraction:0\.15/,
    'the inner-only residual ranker must use the explicitly versioned 15 percent purged validation window');
  assert.match(trainer,/requiredImprovement:0\.00025/);
  assert.match(trainer,/minimumReturnWinRatePct:55/);
  assert.match(trainer,/rankingMinimumReturnGapPct:0\.50/);
  // Use source offsets rather than a brace-based regex: the function has a
  // destructured options parameter whose closing brace precedes its body.
  const classifierProbabilityStart=recurrent.indexOf(
    'export function predictTcnLstmHybridProbability('
  );
  const classifierProbabilityReturn=recurrent.indexOf(
    'return sigmoid(forward.logit);',classifierProbabilityStart
  );
  const classifierProbabilityImplementation=
    classifierProbabilityStart>=0&&classifierProbabilityReturn>=classifierProbabilityStart
      ?recurrent.slice(classifierProbabilityStart,
        classifierProbabilityReturn+'return sigmoid(forward.logit);'.length)
      :'';
  assert.ok(classifierProbabilityImplementation.endsWith('return sigmoid(forward.logit);'));
  assert.doesNotMatch(classifierProbabilityImplementation,/ranking_residual_logit|blendWeight/,
    'the proper-scoring classifier probability must remain independent of ranking features');
  assert.match(recurrent,/export function predictTcnLstmHybridRankingScore[\s\S]*?return Number\(forward\.ranking_score\)/);
  assert.match(recurrent,/RADARX_TCN_LSTM_INDEPENDENT_MULTISCALE_RETURN_RANKER_V2/);
  assert.match(recurrent,/FULL_WINDOW_ATTENTION_POOL[\s\S]*LATEST_LSTM_STATE[\s\S]*TRAILING_4_STEP_MEAN_STATE[\s\S]*TRAILING_8_STEP_MEAN_STATE/);
  assert.doesNotMatch(recurrent,/forward\.logit\s*\+\s*blendWeight\s*\*/);
  assert.doesNotMatch(recurrent,/predictTcnLstmHybridRankingProbability/);
  assert.match(recurrent,/INNER_CLASSIFIER_BRIER_PLUS_INDEPENDENT_MULTISCALE_RETURN_RANKING_V6/);
  assert.match(recurrent,/DEFERRED_UNTIL_DUAL_INNER_GATE/);
  assert.match(recurrent,/projectTcnLstmAuxiliaryGradient/);
  assert.match(recurrent,/PCGRAD_PROJECT_AUXILIARY_RANKING_GRADIENT/);
});

test('Logistic reference threshold and probability evaluation are strictly predeclared and outer-only',async()=>{
  const closure=await readFile(new URL('../core/neural-closure-contracts.mjs',import.meta.url),'utf8');
  const recurrent=await readFile(lstmModuleUrl,'utf8');
  assert.match(closure,/status:'PREDECLARED_FROZEN_REFERENCE_THRESHOLD'/);
  assert.match(closure,/threshold:0\.15/);
  assert.match(closure,/selected_method:calibrationMetadata\?\.selected_method\?\?'NO_CALIBRATION'/);
  assert.match(closure,/outer_validation_labels_used_for_calibrator_fit:false/);
  assert.match(closure,/probability_evaluation_method:calibrationApplied[\s\S]*?RAW_PRIMARY_WITH_TRAIN_ONLY_CROSSFITTED_CALIBRATED_EXECUTION_STAGE/);
  assert.match(closure,/eventRows=holdoutOpeningProtocolStatus\.passed[\s\S]*?\[\.\.\.split\.validation,\.\.\.split\.holdout\][\s\S]*?:\[\.\.\.split\.validation\]/);
  assert.match(closure,/MODEL_PREDICTION_ROW_SET_MISMATCH/);
  assert.match(closure,/logisticThresholdSelectionReady=[\s\S]*?PREDECLARED_FROZEN_REFERENCE_THRESHOLD'[\s\S]*?===0\.15/);
  assert.match(closure,/strictly_beats_logistic_net_pnl/);
  assert.match(closure,/drawdown_no_worse_than_logistic/);
  assert.doesNotMatch(closure,/const thresholdSelection=selectThreshold\(thresholdSelectionRows/);
  assert.match(recurrent,/beats_logistic_anchor:complete&&[\s\S]*modelMetrics\.net_pnl_pct>anchorMetrics\.net_pnl_pct&&[\s\S]*modelMetrics\.max_drawdown_pct<=anchorMetrics\.max_drawdown_pct/);
  assert.doesNotMatch(recurrent,/modelMetrics\.win_rate_pct>anchorMetrics\.win_rate_pct/);
});

test('score-conditioned execution heads receive a matched pooled-only outer-validation ablation with separately frozen risk penalties',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  const recurrent=await readFile(lstmModuleUrl,'utf8');
  const logistic=await readFile(new URL('../core/temporal-logistic-baseline.mjs',import.meta.url),'utf8');
  assert.match(trainer,/predictTcnLstmHybridExecutionHeads/);
  assert.match(trainer,/variant:'POOLED_ONLY'/);
  assert.match(trainer,/pooled_only_execution_risk_adjusted_score/);
  assert.match(trainer,/evaluateExternalExecutionRiskTopK\([\s\S]*?pooledScores[\s\S]*?pooledLambdas/);
  assert.match(trainer,/same_outer_validation_opportunities:true/);
  assert.match(trainer,/separate_inner_selected_risk_penalties:true/);
  assert.match(trainer,/context_risk_penalty_weight:externalExecutionRiskTopK\.risk_penalty_weight/);
  assert.match(trainer,/pooled_only_risk_penalty_weight:pooledOnlyExternalExecutionRiskTopK\.risk_penalty_weight/);
  assert.match(trainer,/outer_validation_used_for_lambda_or_top_k_selection:false/);
  assert.match(trainer,/holdout_rows_or_scores_used:false/);
  assert.match(trainer,/context_minus_pooled_only/);
  assert.match(trainer,/score_conditioned_external_ablation:executionHeadExternalAblation/);
  assert.match(trainer,/externalLogisticExecutionContextProvider:\(modelTrainingRows,scoringRows\)/,
    'the main trainer must fit a separate Logistic context only after the recurrent pre-head training block is fixed');
  assert.ok(trainer.includes('foldCount:9,purgeMs:86_400_000')&&
    trainer.includes('initialTrainingFraction:0.15,validationFraction:0.09'),
    'the execution-context Logistic must reserve later forward folds for OOF residual generation');
  assert.ok(logistic.includes('const tuningFolds=folds.folds.slice(0,3)'),
    'only the first three early folds may select Logistic hyperparameters');
  assert.ok(logistic.includes('const oofBaselineFolds=folds.folds.slice(tuningFolds.length,-2)'),
    'OOF residual scores must come from folds after hyperparameter selection and before the separate calibration folds');
  assert.ok(logistic.includes('oof_baseline_generation_folds:oofBaselineFolds.length'));
  assert.match(trainer,/requireExternalLogisticSelectionBaseline:true/,
    'production inner selection must fail closed without the full ordered Logistic reference');
  assert.match(trainer,/raw_logit:probabilityLogit\(rawProbability\)/,
    'the external Logistic provider must expose its raw probability score separately from calibrated context');
  assert.match(logistic,/const oofPredictionByIndex=new Map/,
    'the Logistic trainer must expose raw purged expanding-fold OOF predictions');
  assert.match(logistic,/maximum_training_label_resolved_at/,
    'each OOF baseline score must carry the last time used to train its fold');
  assert.match(logistic,/oof_prediction_coverage/,
    'the Logistic report must disclose unscored warmup/tail rows');
  assert.match(trainer,/const trainingPredictions=temporalLogisticContext\.oof_predictions\.map/,
    'neural residual training must consume only the purged OOF Logistic predictions');
  assert.match(trainer,/training_predictions_are_out_of_fold:true/,
    'the external Logistic provider must explicitly attest OOF provenance');
  assert.match(trainer,/training_predictions:trainingPredictions,/,
    'the OOF prediction array must be returned under the provider contract key');
  assert.doesNotMatch(trainer,/trainingPredictions=modelTrainingRows\.map/,
    'in-sample Logistic predictions must never be used as neural training residuals');
  assert.ok(recurrent.includes('provided.training_predictions_are_out_of_fold!==true'),
    'the selector must reject non-OOF residual baseline scores');
  assert.match(recurrent,/classifier_baseline_logit:prediction\.rawLogit/,
    'the external raw Logistic logit must be attached to score rows as the classifier residual baseline');
  assert.match(recurrent,/const selectionLogits = selectionRows\.map\(\(row,rowIndex\)/,
    'the neural classifier must be scored from the same ordered Logistic baseline vector');
  assert.match(recurrent,/baseLogit=baselineLogits\[rowIndex\]/);
  assert.match(recurrent,/training_logits_are_purged_out_of_fold:requireExternalLogisticSelectionBaseline/,
    'neural training residuals must be fitted only on strictly purged OOF baseline scores');
  assert.match(recurrent,/selection_logits_from_final_train_only_refit:true/,
    'inner-selection scores must use the final Logistic refit trained only on the earlier training block');
  assert.match(recurrent,/minimumOofTrainingRows=Math\.max\(20,Math\.ceil\(modelTrainingRows\.length\*0\.50\)\)/,
    'at least half of the pre-head model rows must have valid OOF baseline scores');
  assert.match(recurrent,/resolveTcnLstmProfileClassifierBaselineLogit/,
    'frozen full-sequence Logistic logits must also be reused at inference');
  assert.match(recurrent,/resolveTcnLstmInnerSelectionLogisticBaseline/,
    'the internal classifier gate must resolve a matched Logistic baseline distinct from the residual anchor');
  assert.match(recurrent,/external_logistic_raw_logit/,
    'the full-sequence Logistic raw logit must be retained on inner-selection rows');
  assert.match(recurrent,/requireFullSequenceLogistic:requireExternalLogisticSelectionBaseline/,
    'the main inner-selection path must require the exact 696-feature baseline');
  assert.match(trainer,/logistic_feature_vector:buildTcnLstmFlattenedFeatures\(row\.temporal_sequence\)/,
    'the external Logistic context must be derived from the same 24x29 TCN-LSTM sequence channels');
  assert.match(trainer,/feature_schema_id:LOGISTIC_TEMPORAL_SEQUENCE_FEATURE_SCHEMA/,
    'the external context must publish its matched temporal feature schema');
  assert.match(trainer,/buildTcnLstmFlattenedFeatures\(sourceRow\.temporal_sequence\)/,
    'outer inference must apply the exact same sequence-to-Logistic transformation');
  assert.match(trainer,/fitTunedTemporalLogisticBaseline\([\s\S]*?modelTrainingRows/);
  assert.match(trainer,/selectedFit\.execution_logistic_context_model/,
    'outer-validation inference must reuse the exact frozen pre-head Logistic model');
  assert.match(trainer,/temporal_logistic_cv_context_probability/,
    'the external temporal Logistic probability and logit must be recorded for audit');
  assert.match(trainer,/execution_logistic_context_metadata/,
    'the model artifact must preserve the external Logistic context provenance');
  assert.match(recurrent,/variant='LOGIT_CONTEXT_AUGMENTED'/);
  assert.match(recurrent,/variant:'POOLED_ONLY'/);
});


test('fixed-SHA manifest identifies the actual TCN-LSTM selection objective and hashes the exact serialized manifest bytes',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  assert.ok(trainer.includes('objective_id:training.model_internal_diagnostics?.TCN_LSTM_HYBRID?.selection_scoring?.method??null,'),
    'the manifest must bind the actual selected classifier/ranking objective identifier');
  assert.ok(trainer.includes("const experimentManifestBytes=Buffer.from(JSON.stringify(experimentManifest,null,2)+'\\n','utf8');"),
    'manifest hashing must use the exact pretty-printed UTF-8 bytes written to disk');
  assert.ok(trainer.includes('const experimentManifestSha256=sha256(experimentManifestBytes);'),
    'manifest digest must be computed from its serialized bytes');
  assert.ok(trainer.includes('experiment_manifest_sha256:experimentManifestSha256,'),
    'the report integrity block must publish the exact manifest digest');
  assert.ok(trainer.includes("await atomicJson(join(dirname(outputPath),'experiment-manifest.json'),experimentManifest);"),
    'the hashed manifest bytes must match the separately written manifest file');
});

test('TCN-LSTM never opens holdout automatically after external validation',async()=>{
  const recurrent=await readFile(lstmModuleUrl,'utf8');
  assert.match(recurrent,/HOLDOUT_LOCKED_PENDING_EXPLICIT_FINAL_PROTOCOL_AUTHORIZATION/);
  assert.match(recurrent,/VALIDATION_PASSED_HOLDOUT_STILL_LOCKED/);
  assert.doesNotMatch(recurrent,/evaluateCalibratedSplit\(\s*holdoutRows/,
    'no automatic holdout metrics or predictions may be generated by the TCN-LSTM evaluation path');
});

test('Hurdle class-conditional return means are separately calibrated on the later purged execution calibration block',async()=>{
  const [head,contract,returnHead,trainer]=await Promise.all([
    readFile(new URL('../core/temporal-lstm-hybrid.mjs',import.meta.url),'utf8'),
    readFile(new URL('../core/hurdle-v2-artifact-contract.mjs',import.meta.url),'utf8'),
    readFile(new URL('../core/hurdle-return-head.mjs',import.meta.url),'utf8'),
    readFile(trainerUrl,'utf8')
  ]);
  assert.match(head,/fitHurdleConditionalMeanCalibration/);
  assert.match(head,/calibrationPositiveIndexes\.map\(index=>\s*calibrationPredictions\[index\]\.positive_net_return_mean_pct\)/);
  assert.match(head,/calibrationNonPositiveIndexes\.map\(index=>\s*calibrationPredictions\[index\]\.non_positive_net_return_mean_pct\)/);
  assert.match(head,/head\.positive_conditional_mean_model\.conditional_mean_calibration/);
  assert.match(head,/head\.non_positive_conditional_mean_model\.conditional_mean_calibration/);
  assert.match(head,/if\(calibrator\.fitted===true&&positiveMeanCalibrator\.fitted===true&&\s*nonPositiveMeanCalibrator\.fitted===true\)/);
  assert.match(returnHead,/function predictConditionalMean\(normalized, model\)[\s\S]*?conditional_mean_calibration[\s\S]*?Number\(calibration\.slope\)\*raw\+Number\(calibration\.intercept\)/);
  assert.match(contract,/validateConditionalMeanCalibration/);
  assert.match(contract,/validateConditionalMeanCalibration\(\s*model\.conditional_mean_calibration,positive,calibration/);
  assert.match(contract,/HURDLE_V2_PURGED_EXECUTION_HEAD_PLATT_AND_CLASS_MEAN_CALIBRATION_V2/);
  assert.match(contract,/training_provenance:[\s\S]*?conditional_mean_calibration:/);
  assert.match(trainer,/executionHurdleReturnHeads[\s\S]*?positive_conditional_mean_model[\s\S]*?conditional_mean_calibration/);
  assert.match(trainer,/executionHurdleReturnHeads[\s\S]*?non_positive_conditional_mean_model[\s\S]*?conditional_mean_calibration/);
});

test('neural diagnostic predictions do not bypass inner qualification or open the final holdout',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  assert.match(trainer,/function markOuterValidationSuppressed\([\s\S]*?outer_validation_opened:false[\s\S]*?holdout_rows_or_scores_used:false/);
  assert.match(trainer,/if\(cognitiveProfile\.neural_network\?\.probability_ready===true\)/);
  assert.match(trainer,/if\(cognitiveProfile\.hybrid_model\?\.probability_ready===true\)/);
  assert.match(trainer,/if\(temporalProfile\?\._research_fit&&v8Coverage\.complete&&v8PerformanceQualified\)/);
  assert.match(trainer,/if\(!qualificationPassed\)[\s\S]*?INNER_SELECTION_NOT_QUALIFIED_OUTER_VALIDATION_NOT_OPENED[\s\S]*?return;/);
  assert.match(trainer,/if\(attentionInnerQualified&&[\s\S]*?missingAttentionRegimes\.length===0\)/);
  assert.match(trainer,/if\(!args\.hurdleInnerOnly&&innerQualified&&selectedFit!==null&&calibrator\.fitted===true\)/);
  assert.match(trainer,/if\(args\.hurdleInnerOnly\)[\s\S]*?HURDLE_V2_INNER_TRAINING_REPORT_V1[\s\S]*?outer_validation_replay_started:false/);
  assert.match(trainer,/if\(!args\.hurdleInnerOnly\)\s*supports\.validation=assertMinimumClassSupport\('validation',split\.validation\)/,
    'inner-only Hurdle training must not inspect outer-validation class labels');
  assert.match(trainer,/const eventRows=args\.hurdleInnerOnly\?\[\]:\[\.\.\.split\.validation\]/,
    'inner-only Hurdle training must not materialize outer scoring rows');
  assert.match(trainer,/INNER_SELECTION_NOT_QUALIFIED_OUTER_VALIDATION_NOT_OPENED/);
  assert.match(trainer,/runFixedShaBenchmark\(split\.train,/,
    'TCN+Attention must use purged walk-forward folds inside outer training only');
  assert.match(trainer,/hybridInnerBenchmark\.status==='HYBRID_TCN_ATTENTION_ACCEPTED'/,
    'the hybrid may open outer validation only after its own internal profitability/risk gates pass');
  assert.match(trainer,/hybridInnerBenchmark\.walk_forward\?\.folds/,
    'the frozen threshold must be derived from actual purged inner validation folds');
  assert.match(trainer,/outer_validation_rows_seen_by_inner_gate:0/);
  assert.match(trainer,/final_holdout_rows_or_scores_seen_by_inner_gate:0/);
  assert.match(trainer,/const scored=predictionAttempt\(eventRows,[\s\S]*?predictHybridTcnAttention\(row\.temporal_sequence,hybridFit\)/,
    'Hybrid should emit outer-validation predictions for diagnostic measurement even when inner folds are insufficient');
  assert.match(trainer,/passed:hybridInnerQualified[\s\S]*?diagnostic_only:diagnosticOnly/,
    'Hybrid prediction availability must not change its inner qualification status');
  assert.match(trainer,/validateAndPrepareDense4hRows\(split\.train\)/,
    'Dense MLP inner preparation must receive only the shared outer-training rows');
  assert.match(trainer,/runDense4hGeneralizationBenchmark\([\s\S]*?denseInnerPrepared,denseInnerSplit/);
  assert.match(trainer,/denseInnerBenchmark\?\.status==='DENSE4H_OOS_SUPERIORITY_VERIFIED'/);
  assert.match(trainer,/const denseScored=predictionAttempt\(eventRows,[\s\S]*?predictDenseProjectionProbability\(preparedRow\.vector,denseFit\)/,
    'Dense MLP should emit outer-validation predictions for diagnostic measurement when its bootstrap gate is unavailable');
  assert.match(trainer,/passed:denseInnerQualified[\s\S]*?diagnostic_only:diagnosticOnly/,
    'Dense prediction availability must not change its inner qualification status');
  const contracts=await readFile(new URL('../core/neural-closure-contracts.mjs',import.meta.url),'utf8');
  assert.match(contracts,/inner_selection_qualified:qualification\.passed===true/,
    'diagnostic scoring cannot satisfy the inner-selection acceptance gate');
  assert.match(contracts,/const validationPassed=Object\.values\(validationGates\)\.every\(value=>value===true\)/,
    'all original validation gates remain mandatory');
  assert.match(trainer,/outer_validation_rows_seen_by_inner_gate:0/);
  assert.match(trainer,/final_holdout_rows_or_scores_seen_by_inner_gate:0/);
});


test('pre-fitted tied ordered ranker preserves effective parameter count separately from its 696 inference features',async()=>{
  const recurrent=await readFile(lstmModuleUrl,'utf8');
  const newline=String.fromCharCode(10);
  const mappingAnchor='  Object.assign(model, cloneTree(bestModel));'+newline+'  let rankingHeadFit;';
  const mappingStart=recurrent.indexOf(mappingAnchor);
  assert.ok(mappingStart>=0,'pre-fitted ranker mapping must remain explicit and testable');
  const branchStart=recurrent.indexOf('    rankingHeadFit={',mappingStart);
  const branchEnd=recurrent.indexOf(newline+'  }else{',branchStart);
  assert.ok(branchStart>=0&&branchEnd>branchStart,
    'the pre-fitted ranker mapping branch must be present');
  const branch=recurrent.slice(branchStart,branchEnd);
  assert.match(branch,/\.\.\.cloneTree\(preFittedIndependentRankingHead\.training\)/,
    'the effective free-parameter count must be retained from the fitted ranker metadata');
  assert.match(branch,/feature_count:TCN_LSTM_ORDERED_RANKING_FEATURE_COUNT/,
    'the expanded inference feature count must stay 696');
  assert.doesNotMatch(branch,/parameter_count\s*:/,
    'do not overwrite tied free parameters with the expanded 696-feature inference width');
});

// [RUN-HURDLE-INNER-ONLY] Launch real inner-only Hurdle retraining with explicit focused 144-candidate ranker grid.

test('fixed 4h replay expands MLP and temporal training budgets while keeping outer validation and holdout out of fitting',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  assert.match(trainer,/maxNeuralTrainingSamples:32768/,
    'the MLP should be allowed to consume up to 32,768 outer-training rows');
  assert.match(trainer,/temporalOptions:\{\s*minTrainingSamples:240,\s*maxTrainingSamples:32768/,
    'the shared TCN should be allowed to consume up to 16,384 outer-training rows');
  assert.match(trainer,/regimeLocalTcnPyramidMaxTrainingSamples:32768/);
  assert.match(trainer,/regimeLocalTcnMultiscaleMaxTrainingSamples:32768/);
  assert.match(trainer,/regimeLocalTcnAttentionMaxTrainingSamples:32768/);
  assert.match(trainer,/requested_max_training_samples:32768/,
    'the report must state the same cap that the trainer actually requests');
  assert.match(trainer,/training_partition:'FIXED_SHA_OUTER_TRAIN_ONLY'/);
  assert.match(trainer,/validation_or_holdout_rows_seen_by_fit:0/);
});

test('expanded universe coverage accounts for every eligible pair while allowing audited history exclusions',async()=>{
  const trainer=await readFile(trainerUrl,'utf8');
  assert.ok(trainer.includes('symbolResultsAccounted=accountedSymbols.length===selectedSymbols.length'));
  assert.ok(trainer.includes('accountedSymbols.every(symbol=>selectedSymbolSet.has(symbol))'));
  assert.ok(trainer.includes('selectedSymbols.every(symbol=>accountedSymbols.includes(symbol))'));
  assert.ok(trainer.includes('includedSymbolCoverageValid=includedSymbols.length>=40'));
  assert.ok(trainer.includes('includedSymbols.every(symbol=>selectedSymbolSet.has(symbol))'));
  assert.ok(trainer.includes('symbolResultsAccounted&&includedSymbolCoverageValid'));
  assert.doesNotMatch(trainer,/includedSymbols\.length===selectedSymbols\.length/,
    'pairs rejected for incomplete historical candles must not be mistaken for silent universe truncation');
});

