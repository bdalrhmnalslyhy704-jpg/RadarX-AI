#!/usr/bin/env node
import {readFile} from 'node:fs/promises';
import {sha256CanonicalArrayMapped} from '../../phase2/core/neural-closure-contracts.mjs';

const [input,expected]=process.argv.slice(2);
if(!input||!expected) throw new Error('USAGE: verify_cohort.mjs <dataset.json> <expected-sha>');
const payload=JSON.parse(await readFile(input,'utf8'));
if(payload.schema!=='RADARX_BUILD224_BINANCE_SPOT_4H_FIRST_TOUCH_DATASET_V2')
  throw new Error('DATASET_SCHEMA_MISMATCH');
if(!Array.isArray(payload.rows)||payload.rows.length!==32300)
  throw new Error('ROW_COUNT_MISMATCH:'+String(payload.rows?.length));
const actual=sha256CanonicalArrayMapped(payload.rows,row=>({
  id:row.id,symbol:row.symbol,at:row.at,resolved_at:row.resolved_at,
  outcome:row.outcome,target:row.target,
  source_audit_sha256:row.source_audit?.raw_klines_sha256,
  feature_information_cutoff_at:row.feature_information_cutoff_at,
  features:row.features,temporal_sequence:row.temporal_sequence,
  quote_volume_24h:row.quote_volume_24h,
  historical_liquidity:row.historical_liquidity??null,
  feature_snapshot_sha:row.feature_snapshot_sha??null,
  realized_return_pct:row.realized_return_pct
}));
if(payload.dataset_sha256!==actual)
  throw new Error('DECLARED_CANONICAL_SHA_MISMATCH:'+String(payload.dataset_sha256)+':'+actual);
if(actual!==expected)
  throw new Error('FIXED_COHORT_CANONICAL_SHA_MISMATCH:'+actual);
const ids=new Set();
for(const row of payload.rows){
  if(!row||typeof row.id!=='string'||ids.has(row.id)) throw new Error('ROW_ID_INVALID_OR_DUPLICATE');
  ids.add(row.id);
  if(!Array.isArray(row.temporal_sequence)||row.temporal_sequence.length!==24||
     row.temporal_sequence.some(step=>!Array.isArray(step)||step.length!==29))
    throw new Error('TEMPORAL_SEQUENCE_SHAPE_INVALID:'+row.id);
  if(!['UP','DOWN','FLAT'].includes(row.outcome)) throw new Error('OUTCOME_INVALID:'+row.id);
  if(row.target!== (row.outcome==='UP'?1:0)) throw new Error('TARGET_OUTCOME_MISMATCH:'+row.id);
}
process.stdout.write(JSON.stringify({status:'COHORT_CANONICAL_HASH_VERIFIED',dataset_sha256:actual,row_count:payload.rows.length,unique_ids:ids.size}));
