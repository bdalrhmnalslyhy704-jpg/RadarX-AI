import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const trainerPath=new URL('../tools/train-neural-closure-models.mjs',import.meta.url);
const contractsPath=new URL('../core/neural-closure-contracts.mjs',import.meta.url);

test('Hybrid TCN-Attention emits outer-validation diagnostics when inner qualification fails',async()=>{
  const trainer=await readFile(trainerPath,'utf8');
  const start=trainer.indexOf('// Hybrid TCN+Attention:');
  const end=trainer.indexOf('// Dense MLP is qualified',start);
  assert.ok(start>=0&&end>start,'Hybrid training section must exist');
  const section=trainer.slice(start,end);

  assert.match(section,/const scored=predictionAttempt\(eventRows/);
  assert.match(section,/predictHybridTcnAttention\(row\.temporal_sequence,hybridFit\)/);
  assert.doesNotMatch(section,/if\s*\(hybridInnerQualified\)\s*\{\s*const scored=/);
  assert.match(section,/passed:hybridInnerQualified/);
  assert.match(section,/diagnosticOnly\?'DIAGNOSTIC_ONLY':'INNER_QUALIFIED'/);
  assert.match(section,/OUTER_VALIDATION_DIAGNOSTIC_ONLY/);
});

test('Dense MLP emits outer-validation diagnostics without changing its inner acceptance gate',async()=>{
  const trainer=await readFile(trainerPath,'utf8');
  const start=trainer.indexOf('// Dense MLP is qualified');
  const end=trainer.indexOf('// Bind every serialized model',start);
  assert.ok(start>=0&&end>start,'Dense MLP training section must exist');
  const section=trainer.slice(start,end);

  assert.match(section,/const denseScored=predictionAttempt\(eventRows/);
  assert.match(section,/predictDenseProjectionProbability\(preparedRow\.vector,denseFit\)/);
  assert.doesNotMatch(section,/if\s*\(denseInnerQualified\)\s*\{/);
  assert.match(section,/passed:denseInnerQualified/);
  assert.match(section,/diagnosticOnly\?'DIAGNOSTIC_ONLY':'INNER_QUALIFIED'/);
  assert.match(section,/OUTER_VALIDATION_DIAGNOSTIC_ONLY/);
});

test('diagnostic predictions cannot bypass the strict inner qualification requirement',async()=>{
  const contracts=await readFile(contractsPath,'utf8');
  assert.match(contracts,/inner_selection_qualified:qualification\.passed===true/);
  assert.match(contracts,/const validationPassed=Object\.values\(validationGates\)\.every\(value=>value===true\)/);
  assert.match(contracts,/NO_MODEL_PASSED_INNER_AND_OUTER_VALIDATION_GATES/);
});
