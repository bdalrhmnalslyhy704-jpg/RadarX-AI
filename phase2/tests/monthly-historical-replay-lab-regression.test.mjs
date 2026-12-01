import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const sourceUrl=new URL('../tools/monthly-historical-replay-lab.mjs',import.meta.url);

test('monthly replay report references only the declared accepted-anchor counter',async()=>{
  const source=await readFile(sourceUrl,'utf8');
  assert.match(source, /positiveAnchorsAccepted/);
  assert.doesNotMatch(source, /\\bpositiveAnchorsCaptured\\b/);
});


test('monthly replay aggregates compact decision rows instead of retaining full replay reports',async()=>{
  const source=await readFile(sourceUrl,'utf8');
  assert.match(source,/const records=\[\],learningRows=\[\],expectedCaseIds=\[\]/);
  assert.match(source,/summarizeHistoricalLearningDatasetRows\(learningRows/);
  assert.doesNotMatch(source,/reports\.push\(report\)/);
});
