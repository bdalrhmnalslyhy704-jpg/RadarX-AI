#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {readFile,readdir,mkdir,writeFile,rename,unlink} from 'node:fs/promises';
import {join,resolve,dirname} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {
  collectResumableKlines,configureBinanceRequestWeightLimit
} from '../core/neural-closure-resumable-collector.mjs';
import {selectBinanceSpotUsdtUniverse} from '../core/neural-closure-universe.mjs';

const BASE='https://data-api.binance.vision';
const TARGET_LEGACY_SYMBOL_COUNT=532;
const INTERVALS=['1m','5m','15m'];
const INTERVAL_MS={'1m':60_000,'5m':300_000,'15m':900_000};
const RAW_SCHEMA='BINANCE_SPOT_RAW_KLINE_ARCHIVE_V1';
const SOURCE_RUN_ID='50860040376';
const SOURCE_ARTIFACT_ID='17491372544';
const SOURCE_ARTIFACT_SHA256='b82a036dd92376e2e5974ca3ff75e19193fd8a38e7b69a3ccb57d5efca6de8e8';
const root=resolve('.');
const sourceDir=resolve('artifacts/source/raw');
const outputDir=resolve('artifacts/collection/chunks');
const collectionManifestPath=resolve('artifacts/collection/collection-manifest.json');
const universePath=resolve('artifacts/collection/universe-manifest.json');
const reportPath=resolve('reports/full-universe-collection-report.json');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const sleep=ms=>new Promise(resolveSleep=>setTimeout(resolveSleep,ms));
const startMs=Date.now();

async function atomicWrite(path,value){
  await mkdir(dirname(path),{recursive:true});
  const temp=path+'.tmp-'+process.pid;
  await writeFile(temp,value,{flag:'w'});
  await rename(temp,path);
}
async function getJson(route){
  let attempt=0;
  for(;;){
    let response;
    try{
      response=await fetch(new URL('/api/v3/'+route,BASE),{
        headers:{accept:'application/json','user-agent':'RadarX-Build224-Historical-Research/1.0'},
        signal:AbortSignal.timeout(20_000)
      });
    }catch(error){
      if(attempt++>=4)throw new Error('BINANCE_METADATA_NETWORK_FAILURE:'+route+':'+String(error?.message||error));
      await sleep(Math.min(20_000,1000*(2**attempt)));continue;
    }
    if(response.status===451)throw Object.assign(new Error('BINANCE_GEO_RESTRICTION_HTTP_451:'+route),{status:451});
    if(response.status===418)throw Object.assign(new Error('BINANCE_IP_BAN_HTTP_418:'+route),{status:418});
    if(response.status===429||response.status>=500){
      if(attempt++>=6)throw Object.assign(new Error('BINANCE_METADATA_RETRY_EXHAUSTED_HTTP_'+response.status+':'+route),{status:response.status});
      const retryAfter=Number(response.headers.get('retry-after'))*1000;
      await sleep(retryAfter>0?retryAfter:Math.min(60_000,1500*(2**attempt)));
      continue;
    }
    if(!response.ok)throw Object.assign(new Error('BINANCE_METADATA_HTTP_'+response.status+':'+route),{status:response.status});
    return await response.json();
  }
}
function alignAtOrAfter(at,step){return Math.ceil(Number(at)/step)*step;}
function validateKline(row,symbol,interval,previous){
  const step=INTERVAL_MS[interval],at=Number(row?.[0]);
  const open=Number(row?.[1]),high=Number(row?.[2]),low=Number(row?.[3]),close=Number(row?.[4]),volume=Number(row?.[5]);
  if(!Number.isSafeInteger(at)||at%step!==0)throw new Error('ARCHIVE_CANDLE_TIME_INVALID:'+symbol+':'+interval);
  if(![open,high,low,close,volume].every(Number.isFinite)||open<=0||high<=0||low<=0||close<=0||volume<0||
    high<Math.max(open,low,close)||low>Math.min(open,close))
    throw new Error('ARCHIVE_CANDLE_OHLCV_INVALID:'+symbol+':'+interval+':'+at);
  if(previous!==null&&at!==previous+step)
    throw new Error((at===previous?'ARCHIVE_DUPLICATE_CANDLE:':'ARCHIVE_CANDLE_GAP:')+symbol+':'+interval+':'+previous+':'+at);
  return at;
}
function firstMissingOpen(rows,step,expectedStart,expectedEnd,symbol,interval){
  let expected=expectedStart,previous=null;
  for(const row of rows){
    const at=validateKline(row,symbol,interval,previous);
    previous=at;
    if(at<expectedStart||at>expectedEnd)continue;
    if(at<expected)throw new Error('ARCHIVE_CANDLE_OUT_OF_ORDER:'+symbol+':'+interval);
    if(at>expected)return expected;
    expected+=step;
  }
  return expected<=expectedEnd?expected:null;
}
async function readArchive(file){
  const bytes=await readFile(join(sourceDir,file));
  const raw=gunzipSync(bytes);
  const envelope=JSON.parse(raw.toString('utf8'));
  const m=/^([A-Z0-9_]{1,32}USDT)\.(1m|5m|15m)\.json\.gz$/.exec(file);
  if(!m||envelope?.schema!==RAW_SCHEMA||envelope.symbol!==m[1]||
    envelope.interval!==m[2]||!Array.isArray(envelope.rows))
    throw new Error('SOURCE_ARCHIVE_ENVELOPE_INVALID:'+file);
  const step=INTERVAL_MS[m[2]];
  let previous=null;
  for(const row of envelope.rows){
    const at=validateKline(row,m[1],m[2],previous);
    if(at<0)throw new Error('ARCHIVE_TIMESTAMP_NEGATIVE:'+file);
    previous=at;
  }
  return {symbol:m[1],interval:m[2],rows:envelope.rows,
    raw_sha256:hash(raw),compressed_sha256:hash(bytes),
    raw_bytes:raw.length,compressed_bytes:bytes.length,
    first_open_time:envelope.rows.length?Number(envelope.rows[0][0]):null,
    last_open_time:envelope.rows.length?Number(envelope.rows.at(-1)[0]):null,
    row_count:envelope.rows.length};
}
async function auditSourceArchives(){
  const files=(await readdir(sourceDir)).filter(file=>file.endsWith('.json.gz')).sort();
  if(files.length<120)throw new Error('SOURCE_ARCHIVE_FILE_COUNT_TOO_SMALL:'+files.length);
  const bySymbol={};
  const archiveFiles=[];
  for(let i=0;i<files.length;i++){
    const file=files[i],info=await readArchive(file);
    const {rows,...metadata}=info;
    archiveFiles.push({...metadata,file});
    bySymbol[metadata.symbol]??={symbol:metadata.symbol,intervals:{}};
    bySymbol[metadata.symbol].intervals[metadata.interval]={...metadata,file};
    if((i+1)%50===0)console.log(JSON.stringify({event:'SOURCE_ARCHIVE_AUDITED',files:i+1,total:files.length}));
  }
  return {files:archiveFiles,bySymbol};
}
async function classFromArchive(group,expectedByInterval,endTime){
  if(!group)return {status:'NOT_COLLECTED',intervals:{}};
  const intervals={};
  let needsDownload=false;
  let earliestMissing=Infinity;
  for(const interval of INTERVALS){
    const record=group.intervals[interval];
    if(!record){
      needsDownload=true;
      intervals[interval]={status:'NOT_COLLECTED',first_missing_open_time:expectedByInterval[interval]};
      earliestMissing=Math.min(earliestMissing,expectedByInterval[interval]);
      continue;
    }
    const expectedStart=expectedByInterval[interval];
    const expectedEnd=Math.floor(endTime/INTERVAL_MS[interval])*INTERVAL_MS[interval];
    const archived=await readArchive(record.file);
    const missing=firstMissingOpen(archived.rows,INTERVAL_MS[interval],expectedStart,expectedEnd,
      group.symbol,interval);
    archived.rows.length=0;
    if(missing!==null){
      needsDownload=true;
      earliestMissing=Math.min(earliestMissing,missing);
    }
    intervals[interval]={
      status:missing===null?'COMPLETE_TO_SOURCE_END':'PARTIAL',
      row_count:record.row_count,first_open_time:record.first_open_time,
      last_open_time:record.last_open_time,expected_start:expectedStart,
      expected_end:expectedEnd,first_missing_open_time:missing,
      raw_sha256:record.raw_sha256,compressed_sha256:record.compressed_sha256
    };
  }
  return {status:needsDownload?'PARTIAL':'COMPLETE',intervals,
    first_missing_open_time:Number.isFinite(earliestMissing)?earliestMissing:null};
}

async function buildOrReuseUniverse(serverTime,exchangeInfo,tickers,archiveAudit){
  let existing=null;
  try{existing=JSON.parse(await readFile(universePath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
  if(existing?.schema==='RADARX_BUILD224_FULL_UNIVERSE_COLLECTION_MANIFEST_V1'&&
    existing.source_archive?.artifact_id===SOURCE_ARTIFACT_ID&&
    Array.isArray(existing.target_symbols)&&
    Number.isSafeInteger(existing.schedule?.end_time)&&
    existing.schedule?.days===180&&
    existing.schedule?.intervals?.join(',')===INTERVALS.join(',')){
    console.log(JSON.stringify({event:'REUSING_FROZEN_UNIVERSE_MANIFEST',
      candidate_count:existing.universe?.selected_current_eligible_count??existing.target_symbols.length,
      end_time:existing.schedule.end_time}));
    return existing;
  }
  const {eligible,selected}=selectBinanceSpotUsdtUniverse(exchangeInfo,tickers,{
    minimumQuoteVolume:750_000,maxSymbols:1000,includeAllEligible:true,
    historicalEligibilityOnly:true
  });
  const step=900_000;
  const endTime=Math.floor((serverTime-1)/step)*step-step;
  const globalStart=endTime-180*24*60*60_000;
  const exchangeBySymbol=new Map(exchangeInfo.symbols.map(item=>[String(item.symbol),item]));
  const onboard={};
  const target=[];
  for(const item of selected){
    const details=exchangeBySymbol.get(item.symbol);
    const listed=Number(details?.onboardDate);
    const firstAvailable=Number.isSafeInteger(listed)&&listed>0?Math.max(globalStart,listed):globalStart;
    const startTimes=Object.fromEntries(INTERVALS.map(interval=>[
      interval,alignAtOrAfter(firstAvailable,INTERVAL_MS[interval])
    ]));
    onboard[item.symbol]=Number.isSafeInteger(listed)&&listed>0?listed:null;
    const previous=archiveAudit.bySymbol[item.symbol];
    const coverage=await classFromArchive(previous,startTimes,endTime);
    const intervalStartTimes={};
    for(const interval of INTERVALS){
      const intervalReport=coverage.intervals?.[interval];
      const firstMissing=intervalReport?.first_missing_open_time;
      if(Number.isSafeInteger(firstMissing))intervalStartTimes[item.symbol+'|'+interval]=firstMissing;
      else if(intervalReport?.status==='NOT_COLLECTED')
        intervalStartTimes[item.symbol+'|'+interval]=startTimes[interval];
    }
    if(!previous){
      for(const interval of INTERVALS)
        intervalStartTimes[item.symbol+'|'+interval]=startTimes[interval];
    }
    target.push({
      symbol:item.symbol,base_asset:item.base_asset,quote_asset:item.quote_asset,
      onboard_date:onboard[item.symbol],
      first_available_start_times:startTimes,
      previous_archive_status:coverage.status,
      previous_archive_intervals:coverage.intervals??{},
      interval_start_times:intervalStartTimes
    });
  }
  const currentSymbols=new Set(selected.map(item=>item.symbol));
  const archiveOnly=Object.values(archiveAudit.bySymbol)
    .filter(item=>!currentSymbols.has(item.symbol))
    .map(item=>({symbol:item.symbol,status:'ARCHIVE_ONLY_NOT_CURRENTLY_TRADING',
      intervals:Object.fromEntries(INTERVALS.map(interval=>{
        const f=item.intervals[interval];
        return [interval,f?{row_count:f.row_count,first_open_time:f.first_open_time,last_open_time:f.last_open_time}:null];
      }))}));
  const intervalStartTimes=Object.assign({},...target.map(item=>item.interval_start_times));
  const collectSymbols=target.filter(item=>Object.keys(item.interval_start_times).length>0).map(item=>item.symbol);
  const manifest={
    schema:'RADARX_BUILD224_FULL_UNIVERSE_COLLECTION_MANIFEST_V1',
    status:'PREPARED_FOR_RESUMABLE_HISTORICAL_COLLECTION',
    created_at:new Date().toISOString(),
    source:{
      endpoint:BASE,
      archive_run_id:SOURCE_RUN_ID,
      artifact_id:SOURCE_ARTIFACT_ID,
      artifact_sha256:SOURCE_ARTIFACT_SHA256,
      archive_files:archiveAudit.files.length,
      archive_symbols:Object.keys(archiveAudit.bySymbol).length,
      verified_archive_file_count:archiveAudit.files.length,
      verification:'GZIP_JSON_ENVELOPE_AND_PER_CANDLE_TIMESTAMPS_OHLCV_HASHES'
    },
    universe:{
      requested_legacy_target_pairs:TARGET_LEGACY_SYMBOL_COUNT,
      current_exchange_info_candidate_count:eligible.length,
      selected_current_eligible_count:selected.length,
      all_eligible_current_spot_usdt_included:selected.length===eligible.length,
      legacy_target_count_delta:TARGET_LEGACY_SYMBOL_COUNT-selected.length,
      legacy_symbol_names_not_present_in_current_exchange_info_are_not_invented:true,
      methodology:'CURRENT_TRADING_BINANCE_SPOT_USDT_ALL_CANDIDATES_NO_CURRENT_VOLUME_RANK_FILTER; HISTORICAL 24H LIQUIDITY IS APPLIED DURING DATASET LABEL BUILD',
      minimum_historical_quote_volume_usdt:750_000
    },
    schedule:{
      days:180,start_time:globalStart,start_time_iso:new Date(globalStart).toISOString(),
      end_time:endTime,end_time_iso:new Date(endTime).toISOString(),
      source_server_time:serverTime,intervals:INTERVALS
    },
    source_archive_status:{
      symbols:Object.keys(archiveAudit.bySymbol).length,
      current_symbols_already_archived:target.filter(x=>x.previous_archive_status!=='NOT_COLLECTED').length,
      archive_only_symbols:archiveOnly.length,
      complete_to_current_end:target.filter(x=>x.previous_archive_status==='COMPLETE').length,
      partial_to_current_end:target.filter(x=>x.previous_archive_status==='PARTIAL').length,
      newly_missing_symbols:target.filter(x=>x.previous_archive_status==='NOT_COLLECTED').length,
      per_symbol:target.map(x=>({symbol:x.symbol,status:x.previous_archive_status,
        intervals:x.previous_archive_intervals,interval_start_times:x.interval_start_times})),
      archive_only:archiveOnly
    },
    target_symbols:selected.map(item=>item.symbol),
    onboard_dates:onboard,
    interval_start_times:intervalStartTimes,
    collection_symbols:[...new Set(collectSymbols)].sort(),
    completion_policy:{
      do_not_synthesize:true,do_not_bypass_http_451:true,
      atomic_persisted_chunks:true,checksum_verified_resume:true,
      controlled_concurrency:1,request_weight_reserve_fraction:0.5
    }
  };
  await atomicWrite(universePath,JSON.stringify(manifest,null,2)+'\n');
  return manifest;
}

async function main(){
  await mkdir(sourceDir,{recursive:true});
  await mkdir(outputDir,{recursive:true});
  await mkdir(dirname(reportPath),{recursive:true});
  const archiveAudit=await auditSourceArchives();
  console.log(JSON.stringify({event:'SOURCE_ARCHIVE_VERIFIED',
    files:archiveAudit.files.length,symbols:Object.keys(archiveAudit.bySymbol).length}));
  const serverTimePayload=await getJson('time');
  const exchangeInfo=await getJson('exchangeInfo');
  const tickers=await getJson('ticker/24hr');
  const minuteLimit=exchangeInfo?.rateLimits?.find(x=>
    x.rateLimitType==='REQUEST_WEIGHT'&&x.interval==='MINUTE'&&Number(x.intervalNum)===1)?.limit;
  const throttle=configureBinanceRequestWeightLimit(Number(minuteLimit)||6000,{reserveFraction:0.5});
  const manifest=await buildOrReuseUniverse(Number(serverTimePayload.serverTime),exchangeInfo,tickers,archiveAudit);
  const collectionStart=Date.now();
  const rowsBefore=Object.values(archiveAudit.bySymbol).reduce((sum,item)=>
    sum+Object.values(item.intervals).reduce((n,interval)=>n+interval.row_count,0),0);
  const result=await collectResumableKlines({
    symbols:manifest.collection_symbols,intervals:INTERVALS,
    startTime:manifest.schedule.start_time,endTime:manifest.schedule.end_time,
    intervalStartTimes:manifest.interval_start_times,
    outputDir,manifestPath:collectionManifestPath,
    pageLimit:1000,chunkPages:24,maxRetries:7,baseDelayMs:1000,maxDelayMs:60_000,
    onProgress:event=>console.log(JSON.stringify({event:'FULL_UNIVERSE_CHUNK_COMMITTED',...event}))
  });
  const actualNewCandles=Object.values(result.manifest.tasks).reduce((sum,task)=>sum+Number(task.records||0),0);
  const collectionReport={
    schema:'RADARX_BUILD224_FULL_UNIVERSE_COLLECTION_RESULT_V1',
    status:result.status,
    source_archive_run_id:SOURCE_RUN_ID,source_archive_artifact_id:SOURCE_ARTIFACT_ID,
    target_legacy_pairs:TARGET_LEGACY_SYMBOL_COUNT,
    current_eligible_pairs:manifest.universe.selected_current_eligible_count,
    previously_archived_symbols:manifest.source_archive_status.current_symbols_already_archived,
    archive_only_symbols:manifest.source_archive_status.archive_only_symbols,
    complete_before_collection:manifest.source_archive_status.complete_to_current_end,
    partial_before_collection:manifest.source_archive_status.partial_to_current_end,
    newly_missing_before_collection:manifest.source_archive_status.newly_missing_symbols,
    collection_symbols:manifest.collection_symbols.length,
    start_time:manifest.schedule.start_time,end_time:manifest.schedule.end_time,
    interval_start_times:manifest.interval_start_times,
    request_weight_throttle:throttle,
    resumed_chunks:result.reusedThisRun,
    newly_committed_chunks:result.completedThisRun,
    newly_collected_candles:actualNewCandles,
    completed_chunk_count:result.manifest.stats.chunksCompleted,
    collection_stats:result.manifest.stats,
    raw_source_rows_before_collection:rowsBefore,
    generated_at:new Date().toISOString(),
    holdout:'LOCKED_NOT_ACCESSED'
  };
  await atomicWrite(reportPath,JSON.stringify(collectionReport,null,2)+'\n');
  console.log(JSON.stringify(collectionReport,null,2));
}
main().catch(async error=>{
  const failure={
    schema:'RADARX_BUILD224_FULL_UNIVERSE_COLLECTION_RESULT_V1',
    status:'COLLECTION_FAILED_OR_BLOCKED',
    error:String(error?.message||error),
    http_status:Number(error?.status||0)||null,
    source_archive_run_id:SOURCE_RUN_ID,
    source_archive_artifact_id:SOURCE_ARTIFACT_ID,
    generated_at:new Date().toISOString(),
    holdout:'LOCKED_NOT_ACCESSED'
  };
  await mkdir(dirname(reportPath),{recursive:true});
  await atomicWrite(reportPath,JSON.stringify(failure,null,2)+'\n');
  console.error(JSON.stringify(failure,null,2));
  process.exitCode=1;
});
