import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const trainerPath=new URL('../tools/train-neural-closure-models.mjs',import.meta.url);
const source=await readFile(trainerPath,'utf8');

test('staged neural retraining exposes only supported bounded stages',()=>{
  for(const stage of [
    'BASE','TCN_V9','TCN_V10','TCN_V11',
    'TCN_LSTM_INNER','HYBRID_ATTENTION','DENSE_MLP','SUITE_NO_HURDLE'
  ]) assert.ok(source.includes(`'${stage}'`),`missing stage ${stage}`);
  assert.ok(source.includes('args.researchStage===\'FULL\'||args.researchStage===\'TCN_V9\''));
  assert.ok(source.includes('args.researchStage===\'FULL\'||args.researchStage===\'TCN_V10\''));
  assert.ok(source.includes('args.researchStage===\'FULL\'||args.researchStage===\'TCN_V11\''));
});

test('expensive model families are independently gated by their research stage',()=>{
  assert.ok(source.includes("args.researchStage==='FULL'||args.researchStage==='TCN_LSTM_INNER'"));
  assert.ok(source.includes("args.researchStage==='FULL'||args.researchStage==='HYBRID_ATTENTION'||args.researchStage==='SUITE_NO_HURDLE'"));
  assert.ok(source.includes("args.researchStage==='FULL'||args.researchStage==='DENSE_MLP'||args.researchStage==='SUITE_NO_HURDLE'"));
  assert.ok(source.includes("enableRegimeLocalTcnPyramid:args.researchStage==='FULL'||args.researchStage==='TCN_V9'||args.researchStage==='SUITE_NO_HURDLE'"));
  assert.ok(source.includes("enableRegimeLocalTcnMultiscale:args.researchStage==='FULL'||args.researchStage==='TCN_V10'||args.researchStage==='SUITE_NO_HURDLE'"));
  assert.ok(source.includes("enableRegimeLocalTcnAttention:args.researchStage==='FULL'||args.researchStage==='TCN_V11'||args.researchStage==='SUITE_NO_HURDLE'"));
  assert.ok(source.includes("args.researchStage==='FULL'||args.researchStage==='HYBRID_ATTENTION'"));
  assert.ok(source.includes("args.researchStage==='FULL'||args.researchStage==='DENSE_MLP'"));
  assert.ok(source.includes("NOT_SELECTED_IN_RESEARCH_STAGE:'+args.researchStage"));
});

test('the dedicated TCN-LSTM inner stage stays validation-only and returns before final scoring',()=>{
  assert.ok(source.includes("if(args.researchStage==='TCN_LSTM_INNER')args.hurdleInnerOnly=true;"));
  assert.ok(source.includes("holdout:{status:'LOCKED',opened:false,predictions_generated:false"));
  assert.ok(source.includes("outer_validation_replay_started:false,holdout_values_used:false"));
});

test('all stages retain the larger 65,536-sample temporal budget and paper-only policy',()=>{
  assert.ok(source.includes('maxTrainingSamples:65536'));
  assert.ok(source.includes('maxNeuralTrainingSamples:65536'));
  assert.ok(source.includes('real_order_execution:false'));
  assert.ok(source.includes('paper_trading:true'));
});
