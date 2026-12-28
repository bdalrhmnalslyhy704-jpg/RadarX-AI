#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {copyFile,mkdir,readFile,readdir,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {writeRawSpotKlineArchive} from '../core/neural-closure-raw-archive.mjs';

const intervalMs={'1m':60_000,'5m':300_000,'15m':900_000};
const archiveSchema='BINANCE_SPOT_RAW_KLINE_ARCHIVE_V1';
const sourceDir=resolve('artifacts/source/raw');
const chunksDir=resolve('artifacts/collection/chunks');
const universePath=resolve('artifacts/collection/universe-manifest.json');
const collectionManifestPath=resolve('artifacts/collection/collection-manifest.json');
const finalDir=resolve('artifacts/final-raw');
const outputPath=resolve('reports/final-raw-coverage-manifest.json');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const atomicWrite=async(path,value)=>{
  await mkdir(dirname(path),{recursive:true});
  const temp=path+'.tmp-'+process.pid;
  await writeFile(temp,value);
  const {rename}=await import('node:fs/promises');
  await rename(temp,path);
};
function readRowsFromArchive(bytes,file){
  const raw=gunzipSync(bytes),envelope=JSON.parse(raw.toString('utf8'));
  const match=/^([A-Z0-9_]{1,32}USDT)\.(1m|5m|15m)\.json\.gz$/.exec(file);
  if(!match||envelope?.schema!==archiveSchema||envelope.symbol!==match[1]||
    envelope.interval!==match[2]||!Array.isArray(envelope.rows))
    throw new Error('RAW_ARCHIVE_ENVELOPE_INVALID:'+file);
  return {rows:envelope.rows,raw_sha256:sha(raw),compressed_sha256:sha(bytes),
    raw_bytes:raw.length,compressed_bytes:bytes.length};
}
function candleOpen(row){return Number(row?.[0]);}
function validateAndMergeRows(symbol,interval,rows,expectedStart,expectedEnd){
  const step=intervalMs[interval];
  const inRange=rows.filter(row=>candleOpen(row)>=expectedStart&&candleOpen(row)<=expectedEnd)
    .sort((a,b)=>candleOpen(a)-candleOpen(b));
  const unique=[];
  let duplicates=0,conflicts=0,invalid=0;
  for(const row of inRange){
    const at=candleOpen(row);
    const open=Number(row?.[1]),high=Number(row?.[2]),low=Number(row?.[3]),close=Number(row?.[4]),volume=Number(row?.[5]);
    if(!Number.isSafeInteger(at)||at%step!==0||
      ![open,high,low,close,volume].every(Number.isFinite)||open<=0||high<=0||
      low<=0||close<=0||volume<0||high<Math.max(open,low,close)||low>Math.min(open,close)){
      invalid++;continue;
    }
    const prior=unique.at(-1);
    if(prior&&candleOpen(prior)===at){
      duplicates++;
      if(JSON.stringify(prior)!==JSON.stringify(row))conflicts++;
      continue;
    }
    unique.push(row);
  }
  let expected=expectedStart,missing=0,gaps=[];
  for(const row of unique){
    const at=candleOpen(row);
    if(at<expected){invalid++;continue;}
    if(at>expected){
      const count=Math.floor((at-expected)/step);
      missing+=count;
      if(gaps.length<100)gaps.push({from:expected,to:at,missing_candles:count});
    }
    expected=at+step;
  }
  if(expected<=expectedEnd){
    const count=Math.floor((expectedEnd-expected)/step)+1;
    missing+=count;
    if(gaps.length<100)gaps.push({from:expected,to:expectedEnd,missing_candles:count});
  }
  const expectedRows=Math.floor((expectedEnd-expectedStart)/step)+1;
  const status=missing===0&&invalid===0&&conflicts===0&&unique.length===expectedRows
    ?'COMPLETE':'PARTIAL';
  return {rows:unique,status,expected_rows:expectedRows,actual_rows:unique.length,
    missing_rows:missing,duplicates,conflicting_duplicates:conflicts,invalid_rows:invalid,
    first_open_time:unique.length?candleOpen(unique[0]):null,
    last_open_time:unique.length?candleOpen(unique.at(-1)):null,gaps};
}
async function main(){
  const universe=JSON.parse(await readFile(universePath,'utf8'));
  const manifest=JSON.parse(await readFile(collectionManifestPath,'utf8'));
  if(universe?.schema!=='RADARX_BUILD224_FULL_UNIVERSE_COLLECTION_MANIFEST_V1')
    throw new Error('FULL_UNIVERSE_MANIFEST_INVALID');
  if(manifest?.schema!=='RADARX_NEURAL_CLOSURE_RESUMABLE_COLLECTION_V1')
    throw new Error('RESUMABLE_COLLECTION_MANIFEST_INVALID');
  await mkdir(finalDir,{recursive:true});
  const sourceFiles=(await readdir(sourceDir)).filter(file=>file.endsWith('.json.gz'));
  for(const file of sourceFiles)await copyFile(join(sourceDir,file),join(finalDir,file));
  const sourceByKey=new Map();
  for(const file of sourceFiles){
    const m=/^([A-Z0-9_]{1,32}USDT)\.(1m|5m|15m)\.json\.gz$/.exec(file);
    if(m)sourceByKey.set(m[1]+'|'+m[2],file);
  }
  const taskByKey=manifest.tasks??{};
  const outputSymbols=[];
  const intervalReports=[];
  let totalFinalCandles=0;
  for(const item of universe.target_symbols.map(symbol=>({
    symbol,onboard_date:universe.onboard_dates?.[symbol]??null
  }))){
    const symbol=item.symbol;
    const symbolReport={symbol,onboard_date:item.onboard_date,intervals:{},status:'COMPLETE'};
    let symbolComplete=true;
    for(const interval of Object.keys(intervalMs)){
      const step=intervalMs[interval];
      const rawStart=Math.max(universe.schedule.start_time,
        Number.isSafeInteger(Number(item.onboard_date))&&Number(item.onboard_date)>0
          ?Number(item.onboard_date):universe.schedule.start_time);
      const expectedStart=Math.ceil(rawStart/step)*step;
      const expectedEnd=Math.floor(universe.schedule.end_time/step)*step;
      const oldFile=sourceByKey.get(symbol+'|'+interval);
      let rows=[],sourceRecord=null;
      if(oldFile){
        const bytes=await readFile(join(sourceDir,oldFile));
        const old=readRowsFromArchive(bytes,oldFile);
        rows.push(...old.rows);sourceRecord={file:oldFile,
          raw_sha256:old.raw_sha256,compressed_sha256:old.compressed_sha256,
          raw_bytes:old.raw_bytes,compressed_bytes:old.compressed_bytes};
      }
      const task=taskByKey[symbol+'|'+interval];
      let verifiedNewChunks=0,newChunkRows=0;
      if(task){
        const chunks=[...(task.chunks??[])].filter(x=>x.status==='COMPLETE')
          .sort((a,b)=>a.startTime-b.startTime);
        for(const chunk of chunks){
          const bytes=await readFile(join(chunksDir,chunk.file));
          if(sha(bytes)!==chunk.sha256)throw new Error('RESUMABLE_CHUNK_SHA_MISMATCH:'+chunk.file);
          const chunkRows=JSON.parse(bytes.toString('utf8'));
          if(!Array.isArray(chunkRows)||chunkRows.length!==chunk.count)
            throw new Error('RESUMABLE_CHUNK_ROW_COUNT_MISMATCH:'+chunk.file);
          rows.push(...chunkRows);verifiedNewChunks++;newChunkRows+=chunkRows.length;
        }
      }
      const merged=validateAndMergeRows(symbol,interval,rows,expectedStart,expectedEnd);
      if(merged.rows.length){
        const archive=await writeRawSpotKlineArchive({
          symbol,interval,rawRows:merged.rows,archiveDir:finalDir
        });
        totalFinalCandles+=merged.rows.length;
        const detail={
          ...merged,source_archive:sourceRecord,new_chunks:verifiedNewChunks,
          new_chunk_rows:newChunkRows,output_archive:archive.file,
          compressed_sha256:archive.compressed_sha256,raw_sha256:archive.raw_sha256
        };
        symbolReport.intervals[interval]=detail;
        intervalReports.push({symbol,interval,...detail});
      }else{
        symbolReport.intervals[interval]={...merged,source_archive:sourceRecord,
          new_chunks:verifiedNewChunks,new_chunk_rows:newChunkRows,
          status:'NOT_COLLECTED'};
        symbolComplete=false;
      }
      if(merged.status!=='COMPLETE')symbolComplete=false;
    }
    symbolReport.status=symbolComplete?'COMPLETE':'PARTIAL';
    outputSymbols.push(symbolReport);
  }
  const archiveOnly=Object.keys(sourceByKey).filter(key=>
    !universe.target_symbols.includes(key.split('|')[0]));
  const summary={
    schema:'RADARX_BUILD224_FINAL_RAW_ARCHIVE_COVERAGE_MANIFEST_V1',
    status:outputSymbols.every(x=>x.status==='COMPLETE')?'COMPLETE':'PARTIAL',
    source_archive_run_id:universe.source.archive_run_id,
    source_archive_artifact_id:universe.source.artifact_id,
    source_symbols:new Set([...sourceByKey.keys()].map(key=>key.split('|')[0])).size,
    target_current_symbols:universe.target_symbols.length,
    complete_symbols:outputSymbols.filter(x=>x.status==='COMPLETE').length,
    partial_symbols:outputSymbols.filter(x=>x.status==='PARTIAL').length,
    archive_only_symbols:[...new Set(archiveOnly.map(x=>x.split('|')[0]))].length,
    final_raw_candles:totalFinalCandles,
    date_coverage:{
      start_time:universe.schedule.start_time,start_iso:universe.schedule.start_time_iso,
      end_time:universe.schedule.end_time,end_iso:universe.schedule.end_time_iso
    },
    chunks_verified:Object.values(taskByKey).reduce((sum,task)=>
      sum+(task.chunks??[]).filter(chunk=>chunk.status==='COMPLETE').length,0),
    symbols:outputSymbols,intervals:intervalReports,
    holdout:'LOCKED_NOT_ACCESSED',generated_at:new Date().toISOString()
  };
  await atomicWrite(outputPath,JSON.stringify(summary,null,2)+'\n');
  console.log(JSON.stringify({status:summary.status,target_symbols:summary.target_current_symbols,
    complete_symbols:summary.complete_symbols,partial_symbols:summary.partial_symbols,
    archive_only_symbols:summary.archive_only_symbols,final_raw_candles:summary.final_raw_candles,
    date_coverage:summary.date_coverage},null,2));
}
main().catch(error=>{
  console.error(String(error?.stack||error));
  process.exitCode=1;
});
