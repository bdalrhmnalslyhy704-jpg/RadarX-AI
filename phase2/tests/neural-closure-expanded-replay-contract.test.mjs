import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

test('expanded replay refuses a failed or cancelled collector before artifact use',async()=>{
  const workflow=await readFile(new URL('../../.github/workflows/neural-closure-expanded-dataset-replay.yml',import.meta.url),'utf8');
  assert.match(workflow,/if \[ "\$status" = "completed" \]; then/);
  assert.match(workflow,/if \[ "\$conclusion" != "success" \]; then/);
  assert.match(workflow,/SOURCE_COLLECTION_DID_NOT_SUCCEED/);
  assert.match(workflow,/SOURCE_COLLECTION_SUCCESS_CONFIRMED/);
  assert.match(workflow,/\.artifacts\[\] \| select\(\.name == \$name and \.expired == false\)/);
});

test('expanded replay downloads the immutable JSON dataset and verifies its existence before training',async()=>{
  const workflow=await readFile(new URL('../../.github/workflows/neural-closure-expanded-dataset-replay.yml',import.meta.url),'utf8');
  assert.match(workflow,/name: Download immutable source dataset artifact/);
  assert.match(workflow,/path: artifacts\/neural-closure/);
  assert.match(workflow,/test -s artifacts\/neural-closure\/dataset\.json/);
  assert.match(workflow,/--input artifacts\/neural-closure\/dataset\.json/);
  assert.ok(workflow.indexOf('name: Verify source dataset is present')<
    workflow.indexOf('name: Train neural, hybrid and Logistic challengers on the expanded cohort'));
});

test('expanded replay retains real-data, no-holdout-leakage and frozen trading gates',async()=>{
  const workflow=await readFile(new URL('../../.github/workflows/neural-closure-expanded-dataset-replay.yml',import.meta.url),'utf8');
  assert.match(workflow,/--roundTripCostBps 30/);
  assert.match(workflow,/--minimumWinRatePct 55/);
  assert.match(workflow,/--maximumDrawdownPct 8/);
  assert.match(workflow,/HOLDOUT_WAS_OPENED/);
  assert.match(workflow,/HOLDOUT_PREDICTION_ROWS_NOT_ZERO/);
  assert.match(workflow,/EXPECTED_SOURCE_SHA/);
  assert.match(workflow,/SOURCE_ARTIFACT_NAME/);
});
