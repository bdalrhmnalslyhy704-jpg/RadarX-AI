import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const manifestPath=new URL('../../research/experiments/USER_SUPPLIED_MOVER_SCREENSHOTS_20261130.json',import.meta.url);
const manifest=JSON.parse(await readFile(manifestPath,'utf8'));
const captures=manifest.captures||[];
const unique=(rows,field)=>[...new Set(rows.map(row=>row[field]).filter(Boolean))];

test('user screenshot manifest preserves all 40 source rows and deduplicates symbols for study',()=>{
  assert.equal(manifest.schema_version,'RADARX_USER_SUPPLIED_MOVER_SCREENSHOTS_V1');
  assert.equal(captures.length,40);
  assert.deepEqual(captures.map(row=>row.source_row),Array.from({length:40},(_,i)=>i+1));
  const crypto=captures.filter(row=>row.asset_class==='CRYPTO_SPOT_CANDIDATE');
  assert.equal(crypto.length,36);
  assert.equal(unique(crypto,'pair').length,27);
  assert.equal(unique(captures.filter(row=>row.asset_class==='TOKENIZED_SECURITY'),'pair').length,3);
  assert.equal(captures.filter(row=>row.asset_class==='UNRESOLVED').length,1);
  assert.equal(captures.find(row=>row.source_row===1).pair,null);
  assert.equal(manifest.source_capture_timestamp,null);
});

test('repeat screenshots are retained but do not create extra independent coin identities',()=>{
  const counts=new Map();
  for(const row of captures.filter(row=>row.pair)){
    counts.set(row.pair,(counts.get(row.pair)||0)+1);
  }
  const repeated=[...counts.entries()].filter(([,count])=>count>1).sort(([a],[b])=>a.localeCompare(b));
  assert.deepEqual(repeated,[
    ['ATMUSDT',2],['BARDUSDT',2],['EULUSDT',2],['GLMRUSDT',2],
    ['GNSUSDT',2],['INITUSDT',3],['ONEUSDT',2],['RAREUSDT',2]
  ]);
});

test('screenshot 24h observations remain metadata, not event labels or model predictions',()=>{
  for(const row of captures){
    assert.ok(Number.isFinite(row.change_24h_pct));
    assert.ok(Number.isFinite(row.price)&&row.price>0);
    assert.ok(Number.isFinite(row.quote_volume_24h_usdt)&&row.quote_volume_24h_usdt>=0);
    assert.ok(Number.isFinite(row.base_volume_24h)&&row.base_volume_24h>=0);
    assert.ok(typeof row.base_volume_asset_24h==='string'&&row.base_volume_asset_24h.length>0);
  }
  assert.equal(captures.find(row=>row.source_row===37).chart_timeframe,'1h');
  assert.equal(captures.find(row=>row.source_row===38).chart_timeframe,'1h');
  assert.equal(captures.find(row=>row.source_row===39).chart_timeframe,'1h');
  assert.equal(captures.find(row=>row.source_row===40).chart_timeframe,'4h');
  assert.match(manifest.source_timestamp_note,/not timestamps or training labels/);
  assert.match(manifest.rules.screenshot_metrics,/documentary metadata only/);
  assert.match(manifest.rules.crypto_training_replay,/CRYPTO_SPOT_CANDIDATE/);
  assert.match(manifest.rules.tokenized_security,/not used in the crypto replay/);
});
