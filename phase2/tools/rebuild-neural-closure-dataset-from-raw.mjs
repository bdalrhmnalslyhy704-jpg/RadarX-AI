#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {readFile,readdir,mkdir} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {pathToFileURL} from 'node:url';

import {writeJsonObjectWithArrayStreaming} from '../core/neural-closure-json-writer.mjs';
import {verifyBinanceRawArchives} from '../core/neural-closure-archive-guardian.mjs';
import {
  NEURAL_CLOSURE_DATASET_SCHEMA,NEURAL_CLOSURE_DATASET_INTERVALS,
  NEURAL_CLOSURE_MARKET_DATA_POLICY,createNeuralClosureDecisionSchedule,
  parseBinanceSpotKline,verifyNeuralClosureRawCoverage,
  firstProspectiveDecisionWithFullHistory,buildNeuralClosureEventRow
} from '../core/neural-closure-data-builder.mjs';
import {
  NEURAL_CLOSURE_HORIZON_MS,NEURAL_CLOSURE_MODEL_FAMILIES,
  validateFourHourRows,splitFourHourRows,sha256CanonicalArrayMapped
} from '../core/neural-closure-contracts.mjs';

const ARCHIVE_SCHEMA='BINANCE_SPOT_RAW_KLINE_ARCHIVE_V1';
const INTERVAL_MS=Object.freeze({'1m':60_000,'5m':300_000,'15m':900_000});
const FILE_PATTERN=/^([A-Z0-9_]{1,32}USDT)\.(1m|5m|15m)\.json\.gz$/;
const finite=value=>value!==null&&value!==undefined&&value!==''&&
  typeof value!=='boolean'&&Number.isFinite(Number(value));
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const countBy=(rows,key)=>rows.reduce((out,row)=>{
  const value=String(row[key]??'UNKNOWN');
  out[value]=(out[value]||0)+1;
  return out;
},{});
const classSupport=rows=>{
  const positive=rows.filter(row=>row.target===1).length;
  return {rows:rows.length,positive,negative:rows.length-positive};
};

function parseArgs(argv){
  const args={
    inputDir:'artifacts/source/raw',
    output:'artifacts/rebuilt/dataset.json',
    days:180,minSymbols:40,maxSymbols:1000,
    minQuoteVolumeUsdt:750_000,
    sourceRunId:'49362146793'
  };
  for(let i=2;i<argv.length;i++){
    const token=argv[i];
    if(!token.startsWith('--'))throw new Error('UNKNOWN_ARGUMENT:'+token);
    const value=argv[i+1];
    if(value===undefined||value.startsWith('--'))throw new Error('ARGUMENT_VALUE_MISSING:'+token);
    const key=token.slice(2);
    if(['inputDir','output','sourceRunId'].includes(key))args[key]=value;
    else if(['days','minSymbols','maxSymbols','minQuoteVolumeUsdt'].includes(key)){
      const n=Number(value);
      if(!Number.isFinite(n))throw new Error('ARGUMENT_NOT_NUMERIC:'+token);
      args[key]=n;
    }else throw new Error('UNKNOWN_ARGUMENT:'+token);
    i++;
  }
  if(!Number.isInteger(args.days)||args.days<60||args.days>180)
    throw new Error('DAYS_MUST_BE_60_TO_180');
  if(!Number.isInteger(args.minSymbols)||args.minSymbols<10||
    !Number.isInteger(args.maxSymbols)||args.maxSymbols<args.minSymbols||
    args.maxSymbols>1000)
    throw new Error('ARCHIVE_SYMBOL_LIMITS_INVALID');
  if(!finite(args.minQuoteVolumeUsdt)||args.minQuoteVolumeUsdt<750_000)
    throw new Error('MINIMUM_QUOTE_VOLUME_CANNOT_BE_LOWER_THAN_750000_USDT');
  return args;
}

function listArchiveGroups(files){
  const groups=new Map();
  for(const file of files){
    const match=FILE_PATTERN.exec(file);
    if(!match)continue;
    const [,symbol,interval]=match;
    if(!groups.has(symbol))groups.set(symbol,{symbol,files:{}});
    if(groups.get(symbol).files[interval])
      throw new Error('DUPLICATE_RAW_ARCHIVE:'+file);
    groups.get(symbol).files[interval]=file;
  }
  return [...groups.values()].sort((a,b)=>a.symbol.localeCompare(b.symbol));
}

function readArchiveEnvelope(compressedBytes,fileName,{serverTime=null}={}){
  const match=FILE_PATTERN.exec(fileName);
  if(!match)throw new Error('RAW_ARCHIVE_FILENAME_INVALID:'+fileName);
  const [,fileSymbol,fileInterval]=match;
  const rawBytes=gunzipSync(compressedBytes);
  let envelope;
  try{envelope=JSON.parse(rawBytes.toString('utf8'));}
  catch(error){throw new Error('RAW_ARCHIVE_JSON_INVALID:'+fileName+':'+String(error?.message||error));}
  if(envelope?.schema!==ARCHIVE_SCHEMA||
    envelope?.symbol!==fileSymbol||envelope?.interval!==fileInterval||
    !Array.isArray(envelope?.rows)||envelope.rows.some(row=>!Array.isArray(row)))
    throw new Error('RAW_ARCHIVE_ENVELOPE_CONTRACT_INVALID:'+fileName);
  const lastRow=envelope.rows.at(-1);
  const lastClose=Number(lastRow?.[6]);
  if(envelope.rows.length&&(!Number.isSafeInteger(lastClose)||lastClose<=0))
    throw new Error('RAW_ARCHIVE_LAST_CLOSE_INVALID:'+fileName);
  const parsed=serverTime===null?null:envelope.rows.map(row=>
    parseBinanceSpotKline(row,{serverTime,intervalMs:INTERVAL_MS[fileInterval]}));
  return {
    symbol:fileSymbol,interval:fileInterval,rows:envelope.rows,
    candles:parsed,
    record:{
      symbol:fileSymbol,interval:fileInterval,file:fileName,
      compressed_sha256:sha256(compressedBytes),
      raw_sha256:sha256(rawBytes),
      compressed_bytes:compressedBytes.length,
      raw_bytes:rawBytes.length,
      row_count:envelope.rows.length
    },
    first_open_time:envelope.rows.length?Number(envelope.rows[0][0]):null,
    last_open_time:envelope.rows.length?Number(lastRow[0]):null,
    last_close_time:envelope.rows.length?lastClose:null
  };
}

async function loadArchive(path,fileName,serverTime){
  const compressed=await readFile(path);
  const decoded=readArchiveEnvelope(compressed,fileName,{serverTime});
  // The original compressed and uncompressed byte buffers become unreachable
  // once hashes and candle objects are produced.
  return {candles:decoded.candles,record:decoded.record,
    first_open_time:decoded.first_open_time,
    last_open_time:decoded.last_open_time,
    last_close_time:decoded.last_close_time};
}

async function deriveCommonEnd(groups,inputDir){
  const closeCounts=new Map();
  const available=[];
  for(const group of groups){
    const file=group.files['1m'];
    if(!file)continue;
    const bytes=await readFile(join(inputDir,file));
    const decoded=readArchiveEnvelope(bytes,file);
    if(!decoded.rows.length)continue;
    const close=decoded.last_close_time;
    closeCounts.set(close,(closeCounts.get(close)||0)+1);
    available.push({symbol:group.symbol,last_close_time:close});
  }
  const ranked=[...closeCounts.entries()].sort((a,b)=>b[1]-a[1]||b[0]-a[0]);
  if(!ranked.length)throw new Error('NO_ONE_MINUTE_ARCHIVES_WITH_CANDLES');
  const [commonClose,count]=ranked[0];
  const share=count/available.length;
  if(count<Math.max(3,Math.ceil(available.length*0.50)))
    throw new Error('RAW_ARCHIVE_COMMON_END_BOUNDARY_NOT_PROVEN:'+JSON.stringify({
      one_minute_archives:available.length,modal_end_count:count,
      modal_share:share,top_end_times:ranked.slice(0,5)
    }));
  return {commonClose,modalCount:count,oneMinuteArchiveCount:available.length,
    modalShare:share,distinctEndTimes:ranked.length};
}

async function main(){
  const args=parseArgs(process.argv);
  const inputDir=resolve(args.inputDir);
  const outputPath=resolve(args.output);
  const files=await readdir(inputDir);
  const groups=listArchiveGroups(files);
  const completeGroups=groups.filter(group=>
    ['1m','5m','15m'].every(interval=>typeof group.files[interval]==='string'));
  if(completeGroups.length<args.minSymbols)
    throw new Error('COMPLETE_RAW_SYMBOL_TRIPLES_BELOW_MINIMUM:'+completeGroups.length+
      ':required='+args.minSymbols);
  if(completeGroups.length>args.maxSymbols)
    throw new Error('RAW_ARCHIVE_SYMBOL_COUNT_EXCEEDS_LIMIT:'+completeGroups.length+
      ':maximum='+args.maxSymbols);
  if(!completeGroups.some(group=>group.symbol==='BTCUSDT'))
    throw new Error('BTCUSDT_RAW_15M_BENCHMARK_ARCHIVE_REQUIRED');

  const common=await deriveCommonEnd(completeGroups,inputDir);
  const serverTime=common.commonClose+1;
  const schedule=createNeuralClosureDecisionSchedule({serverTime,days:args.days});
  if(schedule.one_minute_end_open_at!==common.commonClose-59_999)
    throw new Error('RAW_ARCHIVE_ONE_MINUTE_END_DOES_NOT_MATCH_180D_SCHEDULE:'+JSON.stringify({
      expected_open:schedule.one_minute_end_open_at,
      archive_last_open:common.commonClose-59_999,
      schedule_last_decision_at:schedule.last_decision_at
    }));
  const receivedAt=Date.now();
  if(receivedAt<schedule.last_decision_at+NEURAL_CLOSURE_HORIZON_MS)
    throw new Error('RAW_ARCHIVE_LABEL_MATURITY_NOT_REACHED');

  const btcGroup=completeGroups.find(group=>group.symbol==='BTCUSDT');
  const btc15=await loadArchive(join(inputDir,btcGroup.files['15m']),
    btcGroup.files['15m'],serverTime);
  const btcCoverage=verifyNeuralClosureRawCoverage({
    minuteCandles:[],fiveMinuteCandles:[],
    fifteenMinuteCandles:btc15.candles,
    benchmarkFifteenMinuteCandles:btc15.candles,
    schedule:{
      ...schedule,
      fifteen_minute_start_open_at:schedule.fifteen_minute_start_open_at,
      fifteen_minute_end_open_at:schedule.fifteen_minute_end_open_at
    },
    allowLeadingGaps:true
  });
  if(!btcCoverage.checks?.fifteen_minute?.valid)
    throw new Error('BTC_15M_ARCHIVE_COVERAGE_INVALID:'+JSON.stringify(btcCoverage.checks));

  const symbolSummaries=[];
  const allRows=[];
  const acceptedArchiveRecords=[];
  const rejectedReasons={};
  let includedSymbolCount=0;
  for(const group of completeGroups){
    const loaded={};
    try{
      for(const interval of ['1m','5m','15m']){
        if(group.symbol==='BTCUSDT'&&interval==='15m'){
          loaded[interval]={candles:btc15.candles,record:btc15.record,
            first_open_time:btc15.first_open_time,last_open_time:btc15.last_open_time,
            last_close_time:btc15.last_close_time};
        }else{
          loaded[interval]=await loadArchive(join(inputDir,group.files[interval]),
            group.files[interval],serverTime);
        }
      }
      const coverage=verifyNeuralClosureRawCoverage({
        minuteCandles:loaded['1m'].candles,
        fiveMinuteCandles:loaded['5m'].candles,
        fifteenMinuteCandles:loaded['15m'].candles,
        benchmarkFifteenMinuteCandles:btc15.candles,
        schedule,allowLeadingGaps:true
      });
      if(!coverage.valid){
        symbolSummaries.push({symbol:group.symbol,status:'REJECTED_INCOMPLETE_RAW_ARCHIVE',
          coverage:coverage.checks,valid_events:0,rejected_events:0,
          historically_ineligible_events:0,expected_events:schedule.decision_count});
        continue;
      }
      const firstEligible=firstProspectiveDecisionWithFullHistory({
        minuteCandles:loaded['1m'].candles,
        fiveMinuteCandles:loaded['5m'].candles,
        fifteenMinuteCandles:loaded['15m'].candles,schedule
      });
      const availableDecisionCount=schedule.decision_times.filter(at=>
        firstEligible!==null&&at>=firstEligible).length;
      const symbolRows=[];
      const symbolRejectedReasons={};
      const historicalIneligibilityReasons={};
      let rejected=0,historicallyIneligible=0;
      for(const decisionAt of schedule.decision_times){
        if(firstEligible===null||decisionAt<firstEligible){
          historicallyIneligible++;
          const key='HISTORICAL_SYMBOL_HISTORY_NOT_YET_AVAILABLE_IN_BACKFILL_WINDOW';
          historicalIneligibilityReasons[key]=(historicalIneligibilityReasons[key]||0)+1;
          continue;
        }
        const built=buildNeuralClosureEventRow({
          symbol:group.symbol,decisionAt,
          minuteCandles:loaded['1m'].candles,
          fiveMinuteCandles:loaded['5m'].candles,
          fifteenMinuteCandles:loaded['15m'].candles,
          benchmarkFifteenMinuteCandles:btc15.candles,
          firstMinuteOpenAt:loaded['1m'].candles[0]?.openTime??schedule.one_minute_start_open_at,
          sourceReceivedAt:receivedAt,
          minimumQuoteVolume24hUsdt:args.minQuoteVolumeUsdt
        });
        if(!built.ready){
          const reason=built.reason||'UNKNOWN_EVENT_REJECTION';
          if(reason==='HISTORICAL_24H_QUOTE_VOLUME_BELOW_MINIMUM'){
            historicallyIneligible++;
            historicalIneligibilityReasons[reason]=(historicalIneligibilityReasons[reason]||0)+1;
          }else{
            rejected++;
            rejectedReasons[reason]=(rejectedReasons[reason]||0)+1;
            symbolRejectedReasons[reason]=(symbolRejectedReasons[reason]||0)+1;
          }
          continue;
        }
        symbolRows.push(built.row);
      }
      const minimumValidEvents=Math.max(60,Math.ceil(availableDecisionCount*0.10));
      if(symbolRows.length<minimumValidEvents){
        symbolSummaries.push({symbol:group.symbol,status:'REJECTED_LOW_VALID_EVENT_COVERAGE',
          valid_events:symbolRows.length,rejected_events:rejected,
          historically_ineligible_events:historicallyIneligible,
          expected_events:schedule.decision_count,
          available_history_events:availableDecisionCount,
          minimum_valid_events:minimumValidEvents,
          rejection_reasons:symbolRejectedReasons,
          historical_ineligibility_reasons:historicalIneligibilityReasons,
          coverage:coverage.checks});
        continue;
      }
      allRows.push(...symbolRows);
      acceptedArchiveRecords.push(
        loaded['1m'].record,loaded['5m'].record,loaded['15m'].record
      );
      symbolSummaries.push({symbol:group.symbol,status:'INCLUDED',
        one_minute_candles:loaded['1m'].candles.length,
        five_minute_candles:loaded['5m'].candles.length,
        fifteen_minute_candles:loaded['15m'].candles.length,
        valid_events:symbolRows.length,rejected_events:rejected,
        historically_ineligible_events:historicallyIneligible,
        expected_events:schedule.decision_count,
        available_history_events:availableDecisionCount,
        minimum_valid_events:minimumValidEvents,
        first_eligible_decision_at:firstEligible,
        rejection_reasons:symbolRejectedReasons,
        historical_ineligibility_reasons:historicalIneligibilityReasons,
        coverage:coverage.checks});
      includedSymbolCount++;
      console.log(JSON.stringify({event:'RAW_ARCHIVE_SYMBOL_REBUILT',
        symbol:group.symbol,included_symbols:includedSymbolCount,
        candidate_symbols:completeGroups.length,rows:allRows.length}));
    }finally{
      for(const interval of ['1m','5m','15m'])loaded[interval]=null;
      if(global.gc)global.gc();
    }
  }
  if(includedSymbolCount<args.minSymbols)
    throw new Error('REBUILT_SYMBOL_COUNT_BELOW_MINIMUM:'+includedSymbolCount+
      ':required='+args.minSymbols);
  if(allRows.length<600)
    throw new Error('REBUILT_COHORT_BELOW_600_ROWS:'+allRows.length);
  if(acceptedArchiveRecords.length!==includedSymbolCount*3)
    throw new Error('REBUILT_ARCHIVE_INTERVAL_COUNT_MISMATCH');
  const archiveVerification=await verifyBinanceRawArchives({
    archiveDirectory:inputDir,
    archiveRecords:acceptedArchiveRecords,
    expectedCount:acceptedArchiveRecords.length
  });
  if(archiveVerification.total_rows<1_000_000)
    throw new Error('RAW_ARCHIVE_BELOW_MILLION_CANDLE_FLOOR:'+archiveVerification.total_rows);

  const validated=validateFourHourRows(allRows);
  allRows.length=0;
  const split=splitFourHourRows(validated);
  const datasetSha=sha256CanonicalArrayMapped(validated,row=>({
    id:row.id,symbol:row.symbol,at:row.at,resolved_at:row.resolved_at,
    outcome:row.outcome,target:row.target,
    source_audit_sha256:row.source_audit.raw_klines_sha256,
    feature_information_cutoff_at:row.feature_information_cutoff_at,
    features:row.features,temporal_sequence:row.temporal_sequence,
    quote_volume_24h:row.quote_volume_24h,
    historical_liquidity:row.historical_liquidity??null,
    feature_snapshot_sha:row.feature_snapshot_sha??null,
    realized_return_pct:row.realized_return_pct
  }));
  const included=symbolSummaries.filter(item=>item.status==='INCLUDED');
  const candidateSymbols=completeGroups.map(item=>item.symbol);
  const rowsSummary={
    rows:validated.length,
    up:validated.filter(row=>row.outcome==='UP').length,
    down:validated.filter(row=>row.outcome==='DOWN').length,
    flat:validated.filter(row=>row.outcome==='FLAT').length,
    included_symbols:included.length,
    archived_candidate_symbols:candidateSymbols.length,
    first_decision_at:Math.min(...validated.map(row=>Number(row.at))),
    last_decision_at:Math.max(...validated.map(row=>Number(row.at))),
    maximum_label_resolved_at:Math.max(...validated.map(row=>Number(row.resolved_at)))
  };
  const sourceCommitSha=String(process.env.GITHUB_SHA||'').toLowerCase();
  if(!/^[a-f0-9]{40}$/.test(sourceCommitSha))
    throw new Error('GITHUB_SOURCE_COMMIT_SHA_REQUIRED');
  const output={
    schema:NEURAL_CLOSURE_DATASET_SCHEMA,
    dataset_sha256:datasetSha,
    source_commit_sha:sourceCommitSha,
    created_at_server_time:receivedAt,
    market_data_endpoint:'ARCHIVED_BINANCE_OFFICIAL_SPOT_REST_KLINES',
    archive_source:{
      workflow_run_id:args.sourceRunId,
      artifact_name:'radarx-build224-neural-closure-dataset-e5f65ed0c07aecf4062c65122d1d89c747bc66bd',
      reconstruction_schema:'RADARX_BUILD224_RAW_ARCHIVE_RECONSTRUCTION_V1',
      raw_archive_directory:inputDir,
      one_minute_archive_count:common.oneMinuteArchiveCount,
      common_last_one_minute_close_time:common.commonClose,
      common_end_symbol_count:common.modalCount,
      common_end_share:common.modalShare,
      source_artifact_bytes:archiveVerification.total_compressed_bytes,
      source_raw_bytes:archiveVerification.total_raw_bytes,
      source_raw_candle_count:archiveVerification.total_rows
    },
    target:{
      definition:validated[0].target_definition,
      semantics:validated[0].target_semantics,
      outcome_source:validated[0].outcome_source,
      horizon_ms:NEURAL_CLOSURE_HORIZON_MS,
      take_profit_pct:3,stop_loss_pct:2,
      execution_return_contract:validated[0].execution_return_contract
    },
    schedule,
    universe:{
      selection:'ARCHIVED_RAW_SPOT_COHORT_RECONSTRUCTED_V1',
      candidate_prefilter:{
        method:'VERIFIED_COMPLETE_BINANCE_SPOT_RAW_ARCHIVE_SYMBOL_TRIPLES',
        exclusion_policy:'MISSING_OR_INVALID_ARCHIVE_TRIPLES_EXCLUDED_FAIL_CLOSED',
        current_24h_ticker_used_for_eligibility:false,
        current_24h_ticker_used_for_ordering:false,
        current_24h_ticker_volume_is_diagnostic_only:true,
        scope:'ARCHIVE_INCLUDED_SYMBOLS_ONLY_NOT_ALL_ELIGIBLE_CLAIM',
        minimum_quote_volume_24h_usdt:args.minQuoteVolumeUsdt,
        maximum_symbols:args.maxSymbols,
        eligible_candidate_count:candidateSymbols.length,
        selected_candidate_count:candidateSymbols.length,
        all_eligible_candidates_included:false,
        hard_cap_failure_mode:'FAIL_CLOSED_NO_TOP_N_TRUNCATION'
      },
      historical_eligibility:{
        method:'SUM_OF_96_CLOSED_15M_KLINE_QUOTE_VOLUME_AT_EACH_DECISION_CLOSE',
        interval:'15m',lookback_candles:96,
        minimum_quote_volume_24h_usdt:args.minQuoteVolumeUsdt,
        future_or_unclosed_candles_used:false,below_threshold_events_excluded:true
      },
      quote_asset:'USDT',
      minimum_quote_volume_24h_usdt:args.minQuoteVolumeUsdt,
      maximum_symbols:args.maxSymbols,
      eligible_candidate_count:candidateSymbols.length,
      selected_candidate_count:candidateSymbols.length,
      all_eligible_candidates_included:false,
      hard_cap_failure_mode:'FAIL_CLOSED_NO_TOP_N_TRUNCATION',
      survivorship_bias_warning:true,
      historical_delisted_asset_coverage:false,
      symbols:candidateSymbols.map(symbol=>({symbol,base_asset:symbol.slice(0,-4),
        quote_asset:'USDT',collection_time_quote_volume_24h_usdt:null})),
      symbol_results:symbolSummaries
    },
    counts:rowsSummary,
    class_support:classSupport(validated),
    data_quality:{
      source:'BINANCE_OFFICIAL_PUBLIC_REST_ONLY',
      reconstruction_source:'PREVIOUSLY_ARCHIVED_BINANCE_SPOT_RAW_KLINES',
      raw_archive_reconstructed:true,
      archive_integrity:archiveVerification,
      raw_archive_files:acceptedArchiveRecords.length,
      raw_archive_records:acceptedArchiveRecords,
      raw_candle_count:archiveVerification.total_rows,
      common_archive_end_boundary:common,
      intervals:NEURAL_CLOSURE_DATASET_INTERVALS,
      feature_masks:{
        micro_5m:'REAL_5M_KLINE_TAKER_BUY_QUOTE_VOLUME',
        order_book:'UNAVAILABLE_MASKED_NO_IMPUTATION',
        aggregate_trades:'UNAVAILABLE_MASKED_NO_IMPUTATION',
        trade_level_volume_profile:'UNAVAILABLE_MASKED_CANDLE_PROXY_ONLY'
      },
      exact_240_closed_1m_bars_required:true,
      no_synthetic_or_mock_rows:true
    },
    partitions:{
      schema:split.schema,days:split.days,counts:split.counts,
      class_support:classSupport
    },
    policy:{
      ...NEURAL_CLOSURE_MARKET_DATA_POLICY,
      candidate_universe_prefilter:'VERIFIED_COMPLETE_ARCHIVED_SPOT_SYMBOL_TRIPLES',
      all_currently_eligible_pairs_included:false,
      real_order_execution:false,paper_trading:true
    },
    models_expected:[...NEURAL_CLOSURE_MODEL_FAMILIES]
  };
  await mkdir(dirname(outputPath),{recursive:true});
  await writeJsonObjectWithArrayStreaming(outputPath,{...output,rows:validated},'rows');
  console.log(JSON.stringify({
    status:'ARCHIVED_RAW_DATASET_REBUILT_READY_FOR_RESEARCH_TRAINING',
    output:outputPath,dataset_sha256:datasetSha,
    source_archive_run_id:args.sourceRunId,
    source_archive_compressed_bytes:archiveVerification.total_compressed_bytes,
    source_archive_raw_candles:archiveVerification.total_rows,
    schedule_last_decision_at:schedule.last_decision_at,
    counts:rowsSummary,class_support:classSupport(validated),
    candidate_selection_mode:'ARCHIVED_RAW_SPOT_COHORT_RECONSTRUCTED',
    all_eligible_market_universe_claim:false,
    holdout_opened:false
  },null,2));
}

const invoked=process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url;
if(invoked){
  try{await main();}
  catch(error){
    console.error(JSON.stringify({
      status:'ARCHIVED_RAW_REBUILD_FAILED_CLOSED',
      code:String(error?.code||error?.message||'UNKNOWN_FAILURE'),
      message:String(error?.message||error),
      policy:{market:'BINANCE_SPOT_ONLY',paper_trading:true,real_order_execution:false}
    },null,2));
    process.exitCode=1;
  }
}

export {listArchiveGroups,readArchiveEnvelope,deriveCommonEnd};
