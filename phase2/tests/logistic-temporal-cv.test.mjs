import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {
  buildPurgedExpandingLogisticFolds,
  fitTunedTemporalLogisticBaseline,
  predictTemporalLogisticProbability,
  predictCrossFittedCalibratedTemporalLogisticProbability,
  evaluateBinaryProbabilityMetrics
} from '../core/temporal-logistic-baseline.mjs';
import {buildTcnLstmAnchorFeatures,buildTcnLstmFlattenedFeatures,
  TCN_LSTM_INPUT_CHANNELS,TCN_LSTM_STEPS}
  from '../core/temporal-lstm-hybrid.mjs';

function cohort(days=90,rowsPerDay=10){
  const rows=[],vectors=[];
  for(let day=0;day<days;day++){
    for(let slot=0;slot<rowsPerDay;slot++){
      const target=slot%2;
      const at=Date.UTC(2026,0,1)+day*86_400_000+slot*60_000;
      rows.push({
        id:'R'+day+'_'+slot,symbol:'T'+slot,at,
        resolved_at:at+4*60*60_000,target,
        realized_return_pct:target?2.7:-2.1
      });
      vectors.push([
        target?1:-1,
        Math.sin(day/7)+slot/rowsPerDay,
        (day-45)/45
      ]);
    }
  }
  return {rows,vectors};
}

test('expanding folds are chronological, non-overlapping and purge a complete UTC day',()=>{
  const {rows}=cohort();
  const result=buildPurgedExpandingLogisticFolds(rows,{
    foldCount:5,purgeMs:86_400_000,initialTrainingFraction:0.32,
    validationFraction:0.12,minimumTrainingRows:100,
    minimumValidationRows:50,minimumClassCount:5
  });
  assert.equal(result.status,undefined);
  assert.equal(result.fold_count,5);
  assert.equal(result.holdout_used,false);
  for(const fold of result.folds){
    assert.equal(fold.chronological_order_verified,true);
    assert.equal(fold.label_resolution_before_validation_verified,true);
    assert.equal(fold.purge_ms,86_400_000);
    assert.ok(fold.training_period.end_at<fold.validation_period.start_at);
    assert.ok(fold.maximum_training_label_resolved_at<fold.validation_start_at);
    assert.ok(fold.purge_row_count>0);
    assert.ok(fold.training_support.positive>0&&fold.training_support.negative>0);
    assert.ok(fold.validation_support.positive>0&&fold.validation_support.negative>0);
  }
  const firstValidation=new Set(result.folds[0].validation_indices);
  const secondValidation=new Set(result.folds[1].validation_indices);
  assert.equal([...firstValidation].some(index=>secondValidation.has(index)),false);
  assert.ok(result.folds[1].train_indices.length>result.folds[0].train_indices.length);
});

test('CV rejects rows whose outcomes are not matured or whose identities are duplicated',()=>{
  const {rows}=cohort();
  const invalid=[...rows];
  invalid[0]={...invalid[0],resolved_at:invalid[0].at-1};
  assert.throws(()=>buildPurgedExpandingLogisticFolds(invalid),/TEMPORAL_LOGISTIC_CV_ROW_INVALID/);
  const duplicate=[...rows,{...rows[0]}];
  assert.throws(()=>buildPurgedExpandingLogisticFolds(duplicate),/TEMPORAL_LOGISTIC_CV_ROW_INVALID/);
});

test('probability metrics calculate Brier, log loss, PR-AUC and ROC-AUC from aligned labels',()=>{
  const metrics=evaluateBinaryProbabilityMetrics([0.9,0.8,0.1,0.2],[1,0,0,1]);
  assert.equal(metrics.sample_count,4);
  assert.equal(metrics.positive_count,2);
  assert.ok(Math.abs(metrics.brier_score-0.325)<1e-12);
  assert.ok(Math.abs(metrics.pr_auc_average_precision-(5/6))<1e-12);
  assert.ok(Math.abs(metrics.roc_auc-0.75)<1e-12);
  assert.ok(Number.isFinite(metrics.log_loss));
});

test('tuned Logistic expands purged OOF coverage while keeping early tuning and final calibration folds disjoint',()=>{
  const {rows,vectors}=cohort(120,10);
  const executionCalls=[];
  const result=fitTunedTemporalLogisticBaseline(rows,vectors,{
    foldCount:10,purgeMs:86_400_000,initialTrainingFraction:0.10,
    validationFraction:0.087,minimumTrainingRows:100,
    minimumValidationRows:50,minimumClassCount:5,
    candidateGrid:[
      {l2:0.001,learningRate:0.01},
      {l2:0.1,learningRate:0.01}
    ],
    maxEpochs:60,seed:22429,
    executionEvaluator:(foldRows,probabilities)=>{
      executionCalls.push(foldRows.length);
      return {trade_count:probabilities.filter(value=>value>=0.15).length,
        execution_reference_threshold:0.15};
    }
  });
  assert.equal(result.report.status,'COMPLETE');
  assert.equal(result.report.fold_count,10);
  assert.equal(result.report.hyperparameter_selection_folds,3);
  assert.equal(result.report.oof_baseline_generation_folds,5);
  assert.equal(result.report.folds[0].role,'HYPERPARAMETER_SELECTION');
  assert.equal(result.report.folds[2].role,'HYPERPARAMETER_SELECTION');
  assert.equal(result.report.folds[3].role,'OOF_BASELINE_GENERATION');
  assert.equal(result.report.folds[7].role,'OOF_BASELINE_GENERATION');
  assert.equal(result.report.folds[6].role,'OOF_BASELINE_GENERATION');
  assert.equal(result.report.folds[8].role,'CALIBRATION_FIT');
  assert.equal(result.report.folds[9].role,'CALIBRATION_CHECK');
  assert.equal(result.report.calibration.fit_fold,9);
  assert.equal(result.report.calibration.check_fold,10);
  assert.equal(result.report.calibration.training_partition_only,true);
  assert.equal(result.report.calibration.outer_validation_used_for_calibrator_fit,false);
  assert.equal(result.report.calibration.outer_validation_used_for_calibrator_selection,false);
  assert.equal(result.report.calibration.holdout_used_for_calibration,false);
  assert.deepEqual(result.report.calibration.method_trials.map(item=>item.method),
    ['NO_CALIBRATION',...(result.report.calibration.platt_fit.fitted?['PLATT_SCALING']:[]),
      ...(result.report.calibration.isotonic_fit.fitted?['ISOTONIC_REGRESSION']:[])]);
  assert.equal(result.report.training_partition_only,true);
  assert.equal(result.report.outer_validation_rows_used,false);
  assert.equal(result.report.holdout_rows_or_labels_used,false);
  assert.equal(result.report.holdout_opened,false);
  assert.equal(result.oof_prediction_coverage.schema,
    'RADARX_PURGED_EXPANDING_TEMPORAL_LOGISTIC_OOF_PREDICTIONS_V1');
  assert.equal(result.oof_prediction_coverage.total_training_rows,rows.length);
  assert.equal(result.oof_prediction_coverage.oof_scored_rows,result.oof_predictions.length);
  assert.ok(result.oof_predictions.length>=Math.ceil(rows.length*0.60),
    'adding one valid OOF fold must raise purged training-score coverage above 60%');
  assert.ok(result.oof_predictions.length<rows.length,
    'warmup/tail rows without a forward purged fold must stay unscored');
  const oofIndices=result.oof_predictions.map(item=>item.index);
  assert.equal(new Set(oofIndices).size,oofIndices.length);
  for(const item of result.oof_predictions){
    assert.equal(item.id,rows[item.index].id);
    assert.equal(item.at,rows[item.index].at);
    assert.ok(item.raw_probability>0&&item.raw_probability<1);
    assert.ok(item.maximum_training_label_resolved_at<item.at);
    assert.equal(item.source_partition,'PURGED_EXPANDING_TRAIN_ONLY_OOF_FOLD');
  }
  assert.equal(result.oof_prediction_coverage.outer_validation_or_holdout_used,false);
  assert.equal(result.report.outer_validation_used_for_hyperparameter_selection,false);
  assert.equal(result.report.execution_metrics_used_for_hyperparameter_selection,false);
  assert.equal(result.report.candidate_results.length,2);
  assert.ok(result.report.selected_configuration.l2===0.001||
    result.report.selected_configuration.l2===0.1);
  assert.equal(executionCalls.length,10);
  assert.ok(result.report.folds.every(fold=>fold.execution_metrics!==null));
  assert.equal(result.model.standardizer.fit_partition,'CURRENT_TRAINING_FOLD_ONLY');
  assert.equal(result.model.standardizer.fit_rows,rows.length);
  const probability=predictTemporalLogisticProbability(vectors[0],result.model);
  assert.ok(probability>0&&probability<1);
  const calibratedProbability=predictCrossFittedCalibratedTemporalLogisticProbability(vectors[0],result.model);
  assert.ok(calibratedProbability>0&&calibratedProbability<1);
  assert.ok(['NO_CALIBRATION','PLATT_SCALING','ISOTONIC_REGRESSION']
    .includes(result.report.calibration.selected_method));
  assert.equal(result.report.random_seed,null,
    'full-batch deterministic optimization must not claim an unused random seed');
  assert.equal(result.report.deterministic_solver_id,'FULL_BATCH_GD_DETERMINISTIC_V1');
});

test('trainer wires tuned Logistic on split.train only and retains legacy fixed reference diagnostics',async()=>{
  const trainer=await readFile(new URL('../tools/train-neural-closure-models.mjs',import.meta.url),'utf8');
  assert.match(trainer,/fitTunedTemporalLogisticBaseline\(\s*split\.train,logisticTrainingVectors/);
  assert.match(trainer,/predictTemporalLogisticProbability/);
  assert.match(trainer,/predictCrossFittedCalibratedTemporalLogisticProbability/);
  assert.match(trainer,/foldCount:5,purgeMs:86_400_000/);
  assert.match(trainer,/initialTrainingFraction:0\.32,validationFraction:0\.12/);
  assert.match(trainer,/calibration_metadata:logisticTuning\.report\.calibration/);
  assert.match(trainer,/logistic_baseline_temporal_cv=\{\s*\.\.\.logisticTuning\.report/);
  assert.match(trainer,/fixedLogisticFit=fitLogisticBaseline\(split\.train\)/);
  assert.match(trainer,/outer_validation_used_for_hyperparameter_selection:false/);
  assert.match(trainer,/holdout_used:false/);
  assert.match(trainer,/threshold:0\.15,roundTripCostBps:args\.roundTripCostBps/);
});



test('TCN-LSTM pooled anchor retains the 29-channel mean and standard deviation',()=>{
  const sequence=Array.from({length:24},(_,step)=>
    Array.from({length:TCN_LSTM_INPUT_CHANNELS},(_,channel)=>
      (step-11.5)/12+channel*0.01));
  const vector=buildTcnLstmAnchorFeatures(sequence);
  assert.equal(TCN_LSTM_INPUT_CHANNELS,29);
  assert.equal(vector.length,58);
  assert.ok(sequence.flat().every(value=>Math.abs(value)<=4));
  for(let channel=0;channel<TCN_LSTM_INPUT_CHANNELS;channel++){
    assert.ok(Math.abs(vector[channel]-channel*0.01)<1e-12);
    assert.ok(Math.abs(vector[TCN_LSTM_INPUT_CHANNELS+channel]-
      Math.sqrt(47.916666666666664/144))<1e-12);
  }
  const malformed=sequence.map(row=>[...row]);
  malformed[23].pop();
  assert.throws(()=>buildTcnLstmAnchorFeatures(malformed));
});

test('fixed-cohort promotion Logistic consumes and persists the full ordered 24x29 tensor',async()=>{
  const trainer=await readFile(new URL('../tools/train-neural-closure-models.mjs',import.meta.url),'utf8');
  assert.match(trainer,/logisticTrainingVectors=split\.train\.map\(row=>\s*buildTcnLstmFlattenedFeatures\(row\.temporal_sequence\)\)/);
  assert.match(trainer,/predictTemporalLogisticProbability\([\s\S]*?buildTcnLstmFlattenedFeatures\(row\.temporal_sequence\)/);
  assert.match(trainer,/LOGISTIC_TEMPORAL_SEQUENCE_FEATURE_SCHEMA/);
  assert.match(trainer,/LOGISTIC_TEMPORAL_SEQUENCE_FEATURE_NAMES\.length!==TCN_LSTM_STEPS\*TCN_LSTM_INPUT_CHANNELS/);
  assert.match(trainer,/modelArtifactsByModel\.LOGISTIC_REGRESSION=logisticArtifact/);
  assert.match(trainer,/trainingArtifacts\.LOGISTIC_REGRESSION=/);
  assert.match(trainer,/feature_transform:'24X29_ROW_MAJOR_FLATTENED_CLOSED_SEQUENCE'/);
  assert.match(trainer,/externalLogisticExecutionContextProvider:\(modelTrainingRows,scoringRows\)/);
  assert.match(trainer,/logistic_feature_vector:buildTcnLstmFlattenedFeatures\(row\.temporal_sequence\)/);
  assert.match(trainer,/buildTcnLstmFlattenedFeatures\(sourceRow\.temporal_sequence\)/);
});

test('matched Logistic baseline preserves all 696 ordered values from the closed 24x29 TCN-LSTM tensor',()=>{
  const sequence=Array.from({length:TCN_LSTM_STEPS},(_,step)=>
    Array.from({length:TCN_LSTM_INPUT_CHANNELS},(_,channel)=>
      (step*TCN_LSTM_INPUT_CHANNELS+channel-348)/100));
  const vector=buildTcnLstmFlattenedFeatures(sequence);
  assert.equal(TCN_LSTM_STEPS,24);
  assert.equal(TCN_LSTM_INPUT_CHANNELS,29);
  assert.equal(vector.length,24*29);
  assert.deepEqual(vector,sequence.flat());
  assert.equal(vector[0],sequence[0][0]);
  assert.equal(vector[29],sequence[1][0]);
  assert.equal(vector[695],sequence[23][28]);
  assert.ok(vector.every(value=>Math.abs(value)<=4));
  assert.throws(()=>buildTcnLstmFlattenedFeatures(sequence.slice(1)));
});
