import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collectResumableKlines} from '../core/neural-closure-resumable-collector.mjs';

const page=({startTime,endTime,limit},step)=>{
  const rows=[];
  for(let at=startTime;at<=endTime&&rows.length<limit;at+=step)
    rows.push([at,'100','101','99','100','10']);
  return rows;
};
const start=()=>Math.ceil(1_700_000_000_000/60_000)*60_000;

test('committed real-shaped chunk is hash-verified and reused after restart',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-resume-'));
  const startTime=start(),manifestPath=join(dir,'manifest.json');
  let requests=0;
  const opts={
    symbols:['BTCUSDT'],intervals:['1m'],startTime,endTime:startTime+9*60_000,
    outputDir:join(dir,'raw'),manifestPath,pageLimit:5,
    fetchPage:async args=>{requests++;return page(args,60_000);}
  };
  try{
    const first=await collectResumableKlines({...opts,stopAfterChunks:1});
    assert.equal(first.status,'STOPPED_AT_CHECKPOINT');
    const before=JSON.parse(await readFile(manifestPath,'utf8'));
    const beforeCalls=requests;
    const second=await collectResumableKlines(opts);
    assert.equal(second.status,'COLLECTION_COMPLETE');
    assert.equal(second.reusedThisRun,1);
    assert.equal(second.manifest.stats.chunksReused,1);
    assert.equal(second.manifest.tasks['BTCUSDT|1m'].records,10);
    assert.equal(requests-beforeCalls,1);
    assert.equal(before.tasks['BTCUSDT|1m'].chunks[0].sha256,
      second.manifest.tasks['BTCUSDT|1m'].chunks[0].sha256);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('multiple pages are grouped into a single persisted checkpoint',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-pages-'));
  let requests=0;
  try{
    const result=await collectResumableKlines({
      symbols:['BTCUSDT'],intervals:['1m'],startTime:start(),endTime:start()+19*60_000,
      outputDir:join(dir,'raw'),manifestPath:join(dir,'manifest.json'),
      pageLimit:5,chunkPages:2,
      fetchPage:async args=>{requests++;return page(args,60_000);}
    });
    assert.equal(result.status,'COLLECTION_COMPLETE');
    assert.equal(result.manifest.tasks['BTCUSDT|1m'].chunks.length,2);
    assert.equal(requests,4);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('timestamp gaps fail closed and leave task incomplete',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-gaps-'));
  const startTime=start();
  try{
    await assert.rejects(collectResumableKlines({
      symbols:['BTCUSDT'],intervals:['1m'],startTime,endTime:startTime+4*60_000,
      outputDir:join(dir,'raw'),manifestPath:join(dir,'manifest.json'),pageLimit:5,
      fetchPage:async args=>page(args,60_000).filter(row=>row[0]!==startTime+2*60_000)
    }),/CANDLE_GAP|CANDLE_COVERAGE_INCOMPLETE/);
    const manifest=JSON.parse(await readFile(join(dir,'manifest.json'),'utf8'));
    assert.notEqual(manifest.tasks['BTCUSDT|1m'].chunks[0]?.status,'COMPLETE');
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('transient HTTP 429 uses bounded exponential retry',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-retry-'));
  const startTime=start();let attempts=0;const delays=[];
  try{
    const result=await collectResumableKlines({
      symbols:['BTCUSDT'],intervals:['1m'],startTime,endTime:startTime+60_000,
      outputDir:join(dir,'raw'),manifestPath:join(dir,'manifest.json'),
      pageLimit:2,maxRetries:2,baseDelayMs:10,sleepFn:async ms=>delays.push(ms),
      fetchPage:async args=>{
        if(++attempts===1){const error=new Error('rate limited');error.status=429;throw error;}
        return page(args,60_000);
      }
    });
    assert.equal(result.status,'COLLECTION_COMPLETE');
    assert.equal(result.manifest.stats.requests,2);
    assert.equal(result.manifest.stats.retries,1);
    assert.deepEqual(delays,[10]);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('concurrent writers are refused while the first collector owns the lock',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-lock-'));
  const startTime=start(),manifestPath=join(dir,'manifest.json');
  let unblock;const gate=new Promise(resolve=>{unblock=resolve;});
  let entered;const firstRequest=new Promise(resolve=>{entered=resolve;});
  const opts={symbols:['BTCUSDT'],intervals:['1m'],startTime,endTime:startTime+60_000,
    outputDir:join(dir,'raw'),manifestPath,pageLimit:2,
    fetchPage:async args=>{entered();await gate;return page(args,60_000);}};
  try{
    const firstRun=collectResumableKlines(opts);
    await firstRequest;
    await assert.rejects(collectResumableKlines(opts),/COLLECTION_LOCK_HELD_BY_PID/);
    unblock();
    assert.equal((await firstRun).status,'COLLECTION_COMPLETE');
  }finally{unblock();await rm(dir,{recursive:true,force:true});}
});

test('per-symbol onboard windows start at the correct available candle',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-symbol-start-'));
  const startTime=start(),symbolStart=startTime+2*60_000;
  try{
    const result=await collectResumableKlines({
      symbols:['ADAUSDT','BTCUSDT'],intervals:['1m'],startTime,
      endTime:startTime+9*60_000,
      symbolStartTimes:{BTCUSDT:symbolStart},
      outputDir:join(dir,'raw'),manifestPath:join(dir,'manifest.json'),
      pageLimit:5,
      fetchPage:async args=>page(args,60_000)
    });
    assert.equal(result.status,'COLLECTION_COMPLETE');
    assert.equal(result.manifest.tasks['ADAUSDT|1m'].records,10);
    assert.equal(result.manifest.tasks['BTCUSDT|1m'].records,8);
    assert.equal(result.manifest.tasks['BTCUSDT|1m'].requested_start_time,symbolStart);
    assert.equal(result.manifest.tasks['BTCUSDT|1m'].aligned_start_time,symbolStart);
  }finally{await rm(dir,{recursive:true,force:true});}
});
