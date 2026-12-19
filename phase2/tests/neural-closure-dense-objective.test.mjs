import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

import {
  fitDenseStandardizer,fitDenseLogisticAnchor,
  fitDenseGeneralizationProjection,predictDenseProjectionProbability,
  normalizeDenseFourHourIdentity
} from '../core/dense-generalization-projection.mjs';

test('Dense MLP research benchmark and final fit use proper Brier objective',async()=>{
  const benchmark=await readFile(new URL('../core/dense-generalization-projection.mjs',import.meta.url),'utf8');
  const trainer=await readFile(new URL('../tools/train-neural-closure-models.mjs',import.meta.url),'utf8');
  assert.ok(benchmark.includes("lossObjective:'BRIER'"));
  assert.ok(trainer.includes("learningRate:0.008,lossObjective:'BRIER'"));
  assert.doesNotMatch(
    benchmark.slice(benchmark.indexOf('export function runDense4hGeneralizationBenchmark')),
    /lossObjective:'FOCAL_ASYMMETRIC_BRIER'/
  );
});

test('proper-Brier Dense MLP fitting returns deterministic bounded probabilities',()=>{
  const rows=Array.from({length:240},(_,index)=>{
    const vector=Array.from({length:35},(_,feature)=>
      Math.sin((index+1)*(feature+2)*0.017)+
      0.3*Math.cos((index+3)*(feature+1)*0.031));
    const signal=0.8*vector[0]-0.45*vector[3]+0.25*vector[11];
    return {
      id:'dense-'+index,symbol:'PAIR'+(index%12)+'USDT',
      vector,target:signal>0?1:0
    };
  });
  const scaler=fitDenseStandardizer(rows);
  const anchor=fitDenseLogisticAnchor(rows,scaler,{iterations:120});
  const fit=fitDenseGeneralizationProjection(rows,anchor,scaler,{
    dropout:0.1,l2:0.08,rank:3,hidden:8,epochs:10,seed:22429,
    learningRate:0.003,lossObjective:'BRIER'
  });
  assert.equal(fit.training_objective,'BRIER');
  assert.ok(Number.isFinite(fit.best_training_brier));
  const first=predictDenseProjectionProbability(rows[0].vector,fit);
  const second=predictDenseProjectionProbability(rows[0].vector,fit);
  assert.ok(Number.isFinite(first)&&first>=0&&first<=1);
  assert.equal(first,second);
});

test('Dense 4H identity accepts the exact official Binance Spot symbol alphabet',()=>{
  for(const symbol of [
    'BTCUSDT','1000SATSUSDT','AB-CDUSDT','AB_CDUSDT','币安人生USDT','牛来USDT'
  ]){
    const id=symbol+':1760000000000';
    assert.deepEqual(normalizeDenseFourHourIdentity({id,symbol}),{id,symbol});
  }
  assert.deepEqual(
    normalizeDenseFourHourIdentity({id:'lower:1760000000000',symbol:'ab_cdUSDT'}),
    {id:'lower:1760000000000',symbol:'AB_CDUSDT'}
  );
  for(const symbol of ['BTC/BUSD','BTCUSDC','BTCUSDT-PERP','BTC USDT','_USDT']){
    assert.equal(normalizeDenseFourHourIdentity({id:'bad:1760000000000',symbol}),null);
  }
});
