#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {
  buildSpotUniverse,
  buildPreMoveTickerActivitySignals,
  rankPreMoveTickerRows,
  MARKET_RADAR_DEFAULTS,
  PRE_MOVE_LOW_VOLUME_WATCH_PRIORITY_MIN_QUOTE_VOLUME
} from '../market/universe-scanner.mjs';
import {isSpotMonitorCandidateSymbol} from '../core/market-wide-light-scan.mjs';

const BASE='https://data-api.binance.vision';
const MINUTE=60_000;
const DAY=24*60*MINUTE;
const SCAN_LIMIT=MARKET_RADAR_DEFAULTS.preMoveCycleScanLimit;
const PINNED_FRACTION=SCAN_LIMIT>1?0.10:0;
const ACTIVITY_PRIORITY_LIMIT=8;
const FIRST_SNAPSHOT=Date.parse('2026-11-29T22:10:00Z');
const EVENT_ONSET=Date.parse('2026-11-30T00:00:00Z');
// Evaluate every minute before the first reference impulse candle.
// The event-onset timestamp itself is excluded to avoid including any post-onset observation.
const SNAPSHOT_TIMES=Array.from(
  {length:(EVENT_ONSET-FIRST_SNAPSHOT)/MINUTE},
  (_,index)=>FIRST_SNAPSHOT+index*MINUTE
);
const FETCH_START=SNAPSHOT_TIMES[0]-DAY-2*MINUTE;
const FETCH_END=SNAPSHOT_TIMES.at(-1)-MINUTE;
const OUTPUT=resolve(process.argv[2]||'artifacts/eul-historical-replay/market-competition.json');

const sha256=value=>createHash('sha256').update(value).digest('hex');
const iso=value=>new Date(value).toISOString();
const sleep=ms=>new Promise(resolveSleep=>setTimeout(resolveSleep,ms));
const finite=value=>Number.isFinite(Number(value));

async function fetchJson(url,label){
  let lastError=null;
  for(let attempt=0;attempt<6;attempt++){
    let response=null;
    try{
      response=await fetch(url,{headers:{accept:'application/json','user-agent':'RadarX-Build224-Market-Competition-Replay/1.0'}});
    }catch(error){
      lastError=error;
      await sleep(300*(attempt+1));
      continue;
    }
    if(response.status===429||response.status>=500){
      const retry=Number(response.headers.get('retry-after'));
      await sleep(Number.isFinite(retry)&&retry>0?retry*1000:700*(attempt+1));
      continue;
    }
    if(response.status===451)throw new Error('BINANCE_GEO_RESTRICTION_451:'+label);
    if(response.status===418)throw new Error('BINANCE_IP_BAN_418:'+label);
    if(!response.ok)throw new Error('BINANCE_HTTP_'+response.status+':'+label);
    const payload=await response.json();
    if(payload&&typeof payload==='object'&&!Array.isArray(payload)&&payload.code!==undefined)
      throw new Error('BINANCE_API_ERROR:'+label+':'+JSON.stringify(payload));
    return payload;
  }
  throw new Error('BINANCE_FETCH_FAILED:'+label+':'+String(lastError?.message||'retry_exhausted'));
}

function cleanCandle(row){
  return {
    openTime:Number(row[0]),open:Number(row[1]),high:Number(row[2]),low:Number(row[3]),
    close:Number(row[4]),closeTime:Number(row[6]),quoteVolume:Number(row[7]),
    tradeCount:Number(row[8])
  };
}

async function fetchSymbolKlines(symbol){
  let cursor=FETCH_START;
  const out=[];
  let pages=0;
  while(cursor<=FETCH_END){
    const url=new URL(BASE+'/api/v3/klines');
    url.searchParams.set('symbol',symbol);
    url.searchParams.set('interval','1m');
    url.searchParams.set('startTime',String(cursor));
    url.searchParams.set('endTime',String(FETCH_END));
    url.searchParams.set('limit','1000');
    const payload=await fetchJson(url,'KLINES_'+symbol);
    if(!Array.isArray(payload))throw new Error('KLINES_NOT_ARRAY:'+symbol);
    if(payload.length===0)break;
    for(const row of payload){
      if(!Array.isArray(row)||row.length<9)throw new Error('KLINE_ROW_INVALID:'+symbol);
      const candle=cleanCandle(row);
      if(candle.openTime>=FETCH_START&&candle.openTime<=FETCH_END)out.push(candle);
    }
    pages++;
    const lastOpen=Number(payload.at(-1)?.[0]);
    if(!Number.isFinite(lastOpen)||lastOpen<cursor)throw new Error('KLINE_PAGINATION_STALLED:'+symbol);
    cursor=lastOpen+MINUTE;
    if(payload.length<1000)break;
    if(pages>4)throw new Error('KLINE_PAGE_LIMIT_EXCEEDED:'+symbol);
  }
  const uniqueRows=new Map(out.map(row=>[row.openTime,row]));
  const candles=[...uniqueRows.values()].sort((a,b)=>a.openTime-b.openTime);
  const digest=sha256(JSON.stringify(candles.map(x=>[
    x.openTime,x.open,x.high,x.low,x.close,x.quoteVolume,x.tradeCount
  ])));
  return {symbol,candles,pages,digest};
}

async function mapLimit(items,limit,fn){
  const out=new Array(items.length);
  let next=0;
  let completed=0;
  const workers=Array.from({length:Math.min(limit,items.length)},async()=>{
    while(true){
      const index=next++;
      if(index>=items.length)return;
      const item=items[index];
      try{out[index]={ok:true,value:await fn(item,index)};}
      catch(error){out[index]={ok:false,error:String(error?.message||error),symbol:item.symbol};}
      completed++;
      if(completed%50===0)console.log('MARKET_COMPETITION_PROGRESS '+JSON.stringify({
        completed,total:items.length
      }));
    }
  });
  await Promise.all(workers);
  return out;
}

function assertHistoricalRowsOrdered(rows){
  if(!rows.length)return {ok:false,reason:'NO_HISTORICAL_CANDLES'};
  for(let i=1;i<rows.length;i++){
    if(rows[i].openTime<=rows[i-1].openTime||
       ![rows[i].open,rows[i].high,rows[i].low,rows[i].close,rows[i].quoteVolume,rows[i].tradeCount].every(Number.isFinite)||
       rows[i].quoteVolume<0||rows[i].tradeCount<0){
      return {ok:false,reason:'INVALID_OR_NON_MONOTONIC_KLINE',at:iso(rows[i].openTime)};
    }
  }
  // Binance does not necessarily emit a 1m candle for a minute with no trades.
  // Sparse but ordered bars are valid; they represent zero-trade intervals.
  return {ok:true};
}

/**
 * Reconstruct the same rolling 24h fields a Binance 24h ticker exposes.
 * For a newly listed pair, use all candles since its first available candle,
 * matching the exchange's shorter-than-24h listing window.
 */
export function rollingTickerAt(candles,at){
  if(!Array.isArray(candles)||!candles.length||!Number.isFinite(Number(at)))return null;
  const start=Math.max(Number(at)-DAY,Number(candles[0].openTime));
  // Binance may omit a minute kline when no trades occurred. Sum the available
  // closed bars in the window instead of falsely treating a quiet minute as a data gap.
  const rows=candles.filter(row=>row.openTime>=start&&row.openTime<at&&row.closeTime<at);
  if(!rows.length)return null;
  const first=rows[0],last=rows.at(-1);
  const quoteVolume24h=rows.reduce((sum,row)=>sum+row.quoteVolume,0);
  const tradeCount24h=rows.reduce((sum,row)=>sum+row.tradeCount,0);
  if(![quoteVolume24h,tradeCount24h,last.close,first.open].every(Number.isFinite)||
     quoteVolume24h<0||tradeCount24h<0||first.open<=0)return null;
  return {
    symbol:null,lastPrice:last.close,highPrice24h:Math.max(...rows.map(x=>x.high)),
    lowPrice24h:Math.min(...rows.map(x=>x.low)),quoteVolume24h,tradeCount24h,
    priceChange24h:(last.close/first.open-1)*100,window_candle_count:rows.length,
    window_start:iso(first.openTime),window_end:iso(last.closeTime)
  };
}

function activityCompare(a,b){
  return Number(b.activity.score)-Number(a.activity.score)||
    Number(b.activity.volume_acceleration_ratio)-Number(a.activity.volume_acceleration_ratio)||
    Number(b.activity.trade_acceleration_ratio)-Number(a.activity.trade_acceleration_ratio)||
    a.symbol.localeCompare(b.symbol);
}

export function buildMarketRankingAtTime({at,universe,marketCandles,lowVolumeWatchRotationOffset=0}){
  const tickerRows=[];
  const recentRows={};
  const priorRows={};
  const metricsReady=[];
  for(const symbol of universe){
    const candles=marketCandles.get(symbol.symbol);
    const current=rollingTickerAt(candles,at);
    const latest=rollingTickerAt(candles,at-MINUTE);
    const older=rollingTickerAt(candles,at-2*MINUTE);
    if(!current)continue;
    current.symbol=symbol.symbol;
    tickerRows.push({
      symbol:symbol.symbol,lastPrice:current.lastPrice,quoteVolume:current.quoteVolume24h,
      quoteVolume24h:current.quoteVolume24h,
      count:current.tradeCount24h,tradeCount24h:current.tradeCount24h,
      priceChangePercent:current.priceChange24h,
      highPrice:current.highPrice24h,lowPrice:current.lowPrice24h,closeTime:at-1
    });
    if(latest&&older){
      recentRows[symbol.symbol]={
        quote_volume_24h:latest.quoteVolume24h,trade_count_24h:latest.tradeCount24h
      };
      priorRows[symbol.symbol]={
        quote_volume_24h:older.quoteVolume24h,trade_count_24h:older.tradeCount24h
      };
    }
    metricsReady.push({
      symbol:symbol.symbol,quote_volume_24h:current.quoteVolume24h,
      trade_count_24h:current.tradeCount24h,price:current.lastPrice,
      price_change_24h_pct:current.priceChange24h,
      window_candle_count:current.window_candle_count
    });
  }
  const baselineState={version:1,snapshots:[
    {captured_at:at-MINUTE,rows:recentRows},
    {captured_at:at-2*MINUTE,rows:priorRows}
  ]};
  const activitySignals=buildPreMoveTickerActivitySignals(tickerRows,baselineState,at);
  const discovery=rankPreMoveTickerRows(tickerRows,universe,{
    minQuoteVolume24h:MARKET_RADAR_DEFAULTS.minQuoteVolume24h,
    limit:SCAN_LIMIT,rotationOffset:0,activitySignals,
    pinnedFraction:PINNED_FRACTION,activityPriorityLimit:ACTIVITY_PRIORITY_LIMIT,
    lowVolumeWatchRotationOffset
  });
  const tickerBySymbol=new Map(tickerRows.map(row=>[row.symbol,row]));
  const activityRows=[...activitySignals.entries()].map(([symbol,activity])=>({
    symbol,activity,ticker:tickerBySymbol.get(symbol)
  })).filter(x=>x.ticker&&x.activity.score>=3&&
    x.activity.volume_acceleration_ratio>=1.35&&
    x.activity.trade_acceleration_ratio>=1.30);
  const pinnedCount=tickerRows.length>SCAN_LIMIT?Math.min(Math.ceil(SCAN_LIMIT*PINNED_FRACTION),discovery.length):0;
  const pinnedSymbols=new Set(discovery.slice(0,pinnedCount).map(x=>x.symbol));
  const lowVolumeCompetitors=activityRows.filter(x=>
    !pinnedSymbols.has(x.symbol)&&
    x.ticker.quoteVolume>=PRE_MOVE_LOW_VOLUME_WATCH_PRIORITY_MIN_QUOTE_VOLUME&&
    x.ticker.quoteVolume<MARKET_RADAR_DEFAULTS.minQuoteVolume24h
  ).sort(activityCompare);
  const topActivityCompetitors=activityRows.sort(activityCompare).slice(0,20);
  const eulTicker=tickerBySymbol.get('EULUSDT')||null;
  const eulSignal=activitySignals.get('EULUSDT')||null;
  const eulSelected=discovery.find(x=>x.symbol==='EULUSDT')||null;
  const eulLowVolumeIndex=lowVolumeCompetitors.findIndex(x=>x.symbol==='EULUSDT');
  return {
    at:iso(at),
    universe_symbol_total:tickerRows.length,
    historical_ticker_metrics_ready_total:metricsReady.length,
    historical_ticker_metrics_missing_total:0,
    activity_baseline_ready_total:Object.keys(recentRows).length,
    activity_baseline_missing_total:tickerRows.length-Object.keys(recentRows).length,
    activity_signal_total:activitySignals.size,
    qualifying_activity_competitor_total:activityRows.length,
    low_volume_competitor_total:lowVolumeCompetitors.length,
    scanner_contract:{
      deep_scan_limit:SCAN_LIMIT,pinned_fraction:PINNED_FRACTION,
      activity_priority_limit:ACTIVITY_PRIORITY_LIMIT,
      min_entry_quote_volume_usdt:MARKET_RADAR_DEFAULTS.minQuoteVolume24h,
      low_volume_watch_floor_usdt:PRE_MOVE_LOW_VOLUME_WATCH_PRIORITY_MIN_QUOTE_VOLUME
    },
    eul:{
      present_in_point_in_time_rows:!!eulTicker,
      quote_volume_24h_usdt:eulTicker?.quoteVolume??null,
      price_usdt:eulTicker?.lastPrice??null,
      activity_score:eulSignal?.score??null,
      volume_acceleration_ratio:eulSignal?.volume_acceleration_ratio??null,
      trade_acceleration_ratio:eulSignal?.trade_acceleration_ratio??null,
      qualifies_activity_priority:!!eulSignal&&eulSignal.score>=3&&
        eulSignal.volume_acceleration_ratio>=1.35&&eulSignal.trade_acceleration_ratio>=1.30,
      rank_in_low_volume_activity_competitors:eulLowVolumeIndex>=0?eulLowVolumeIndex+1:null,
      selected_in_reserved_low_volume_lane:eulSelected?.low_volume_watch_priority_selected===true,
      selected_in_any_activity_priority_lane:eulSelected?.ticker_activity_priority_selected===true,
      selected_in_pinned_lane:pinnedSymbols.has('EULUSDT'),
      selected_in_deep_scan_at_rotation_offset_zero:!!eulSelected,
      selected_independent_of_rotation_cursor:
        eulSelected?.ticker_activity_priority_selected===true||pinnedSymbols.has('EULUSDT'),
      selected_under_previous_top_rank_policy:eulLowVolumeIndex===0,
      low_volume_watch_rotation_offset:lowVolumeWatchRotationOffset
    },
    low_volume_watch_rotation_pool_size:discovery.low_volume_watch_rotation_pool_size??0,
    low_volume_watch_rotation_advance_count:discovery.low_volume_watch_rotation_advance_count??0,
    low_volume_watch_rotation_selected_symbol:discovery.low_volume_watch_rotation_selected_symbol??null,
    selected_deep_scan_symbols:discovery.map((row,index)=>({
      position:index+1,symbol:row.symbol,
      quote_volume_24h_usdt:row.quoteVolume24h,
      activity_score:row.pre_move_activity_score,
      activity_priority:row.ticker_activity_priority_selected===true,
      low_volume_watch_priority:row.low_volume_watch_priority_selected===true
    })),
    top_activity_competitors:topActivityCompetitors.slice(0,20).map((x,index)=>({
      rank:index+1,symbol:x.symbol,quote_volume_24h_usdt:x.ticker.quoteVolume,
      activity_score:x.activity.score,
      volume_acceleration_ratio:x.activity.volume_acceleration_ratio,
      trade_acceleration_ratio:x.activity.trade_acceleration_ratio
    })),
    low_volume_activity_competitors:lowVolumeCompetitors.slice(0,20).map((x,index)=>({
      rank:index+1,symbol:x.symbol,quote_volume_24h_usdt:x.ticker.quoteVolume,
      activity_score:x.activity.score,
      volume_acceleration_ratio:x.activity.volume_acceleration_ratio,
      trade_acceleration_ratio:x.activity.trade_acceleration_ratio
    }))
  };
}

async function main(){
  console.log('EUL_MARKET_COMPETITION_START '+JSON.stringify({
    snapshots_utc:SNAPSHOT_TIMES.map(iso),
    klines_window_start_utc:iso(FETCH_START),
    klines_window_end_utc:iso(FETCH_END),
    scanner_deep_scan_limit:SCAN_LIMIT
  }));
  const exchangeInfo=await fetchJson(BASE+'/api/v3/exchangeInfo','EXCHANGE_INFO');
  const fullUniverse=buildSpotUniverse(exchangeInfo,'USDT');
  const universe=fullUniverse.filter(row=>row.symbol==='BTCUSDT'||isSpotMonitorCandidateSymbol(row.symbol));
  const fetchResults=await mapLimit(universe,5,async row=>await fetchSymbolKlines(row.symbol));
  const marketCandles=new Map();
  const failed=[];
  const noHistory=[];
  const integrityIssues=[];
  const allHash= createHash('sha256');
  let downloadedCandleTotal=0;
  let pageTotal=0;
  for(let i=0;i<fetchResults.length;i++){
    const result=fetchResults[i];
    const symbol=universe[i].symbol;
    if(!result.ok){failed.push({symbol,error:result.error});continue;}
    const value=result.value;
    downloadedCandleTotal+=value.candles.length;
    pageTotal+=value.pages;
    allHash.update(symbol+'|'+value.digest+'\n');
    if(!value.candles.length){noHistory.push(symbol);continue;}
    const continuity=assertHistoricalRowsOrdered(value.candles);
    if(!continuity.ok){integrityIssues.push({symbol,...continuity});continue;}
    marketCandles.set(symbol,value.candles);
  }
  console.log('EUL_MARKET_COMPETITION_DOWNLOAD_COMPLETE '+JSON.stringify({
    current_spot_usdt_universe:fullUniverse.length,
    monitor_candidate_universe:universe.length,
    downloaded_candles:downloadedCandleTotal,pages:pageTotal,
    symbols_with_history:marketCandles.size,fetch_failed:failed.length,
    no_historical_data:noHistory.length,integrity_issues:integrityIssues.length
  }));
  // Counterfactual: each minute is treated as one completed discovery cycle.
  // This evaluates the round-robin policy but is NOT a claim about the historical
  // live service cadence or its unarchived durable cursor.
  let lowVolumeWatchRotationOffset=0;
  const snapshots=SNAPSHOT_TIMES.map((at,index)=>{
    const snapshot=buildMarketRankingAtTime({
      at,universe,marketCandles,lowVolumeWatchRotationOffset
    });
    if(snapshot.low_volume_watch_rotation_advance_count>0)lowVolumeWatchRotationOffset++;
    if((index+1)%10===0)console.log('MARKET_COMPETITION_RANK_PROGRESS '+JSON.stringify({
      completed:index+1,total:SNAPSHOT_TIMES.length,at:snapshot.at,
      eul_qualifies:snapshot.eul.qualifies_activity_priority,
      eul_low_volume_rank:snapshot.eul.rank_in_low_volume_activity_competitors,
      eul_reserved_lane:snapshot.eul.selected_in_reserved_low_volume_lane,
      rotation_offset:snapshot.eul.low_volume_watch_rotation_offset
    }));
    return snapshot;
  });
  const pointInTimeTotals=snapshots.map(snapshot=>({
    at:snapshot.at,universe:snapshot.universe_symbol_total,
    metrics_ready:snapshot.historical_ticker_metrics_ready_total,
    coverage_ratio:snapshot.universe_symbol_total?
      snapshot.historical_ticker_metrics_ready_total/snapshot.universe_symbol_total:0
  }));
  const eulActivityWindows=snapshots.filter(x=>x.eul.qualifies_activity_priority);
  const eulReservedLaneWindows=snapshots.filter(x=>x.eul.selected_in_reserved_low_volume_lane);
  const eulAnyPriorityWindows=snapshots.filter(x=>x.eul.selected_in_any_activity_priority_lane);
  const eulDeepScanOffsetZeroWindows=snapshots.filter(x=>x.eul.selected_in_deep_scan_at_rotation_offset_zero);
  const eulPreviousTopRankPolicyWindows=snapshots.filter(x=>x.eul.selected_under_previous_top_rank_policy);
  const lowVolumeLaneSelectedSymbols=[...new Set(snapshots
    .map(x=>x.low_volume_watch_rotation_selected_symbol).filter(Boolean))];
  const lowVolumeLaneSymbolCounts={};
  for(const snapshot of snapshots){
    const symbol=snapshot.low_volume_watch_rotation_selected_symbol;
    if(symbol)lowVolumeLaneSymbolCounts[symbol]=(lowVolumeLaneSymbolCounts[symbol]||0)+1;
  }
  const eulRankedLowVolumeWindows=snapshots.filter(x=>
    Number.isFinite(x.eul.rank_in_low_volume_activity_competitors)
  );
  const bestEulLowVolumeRank=eulRankedLowVolumeWindows.length
    ?Math.min(...eulRankedLowVolumeWindows.map(x=>x.eul.rank_in_low_volume_activity_competitors))
    :null;
  const eulMinuteSummary={
    minutes_evaluated:snapshots.length,
    window_start_utc:iso(FIRST_SNAPSHOT),
    window_end_utc:iso(EVENT_ONSET-MINUTE),
    event_onset_utc:iso(EVENT_ONSET),
    eul_activity_qualified_minutes:eulActivityWindows.length,
    eul_activity_first_utc:eulActivityWindows[0]?.at??null,
    eul_activity_last_utc:eulActivityWindows.at(-1)?.at??null,
    eul_low_volume_ranked_minutes:eulRankedLowVolumeWindows.length,
    best_low_volume_activity_rank:bestEulLowVolumeRank,
    eul_reserved_low_volume_lane_minutes:eulReservedLaneWindows.length,
    eul_any_activity_priority_lane_minutes:eulAnyPriorityWindows.length,
    eul_selected_in_deep_scan_at_rotation_offset_zero_minutes:eulDeepScanOffsetZeroWindows.length,
    eul_selected_under_previous_top_rank_policy_minutes:eulPreviousTopRankPolicyWindows.length,
    low_volume_lane_distinct_symbols_selected:lowVolumeLaneSelectedSymbols.length,
    low_volume_lane_selected_symbol_counts:lowVolumeLaneSymbolCounts,
    simulated_low_volume_rotation_final_offset:lowVolumeWatchRotationOffset,
    simulation_assumption:'ONE_MINUTE_EQUALS_ONE_COMPLETED_SCAN_CYCLE; ACTUAL_HISTORICAL_SERVICE_CADENCE_AND_CURSOR_ARE_UNAVAILABLE',
    first_reserved_lane_utc:eulReservedLaneWindows[0]?.at??null,
    first_any_activity_priority_utc:eulAnyPriorityWindows[0]?.at??null,
    first_deep_scan_offset_zero_utc:eulDeepScanOffsetZeroWindows[0]?.at??null,
    qualification_timeline:eulActivityWindows.map(x=>({
      at:x.at,price_usdt:x.eul.price_usdt,
      quote_volume_24h_usdt:x.eul.quote_volume_24h_usdt,
      activity_score:x.eul.activity_score,
      volume_acceleration_ratio:x.eul.volume_acceleration_ratio,
      trade_acceleration_ratio:x.eul.trade_acceleration_ratio,
      low_volume_competitor_rank:x.eul.rank_in_low_volume_activity_competitors,
      selected_reserved_lane:x.eul.selected_in_reserved_low_volume_lane,
      selected_under_previous_top_rank_policy:x.eul.selected_under_previous_top_rank_policy,
      selected_any_activity_lane:x.eul.selected_in_any_activity_priority_lane,
      low_volume_watch_rotation_offset:x.eul.low_volume_watch_rotation_offset,
      reserved_lane_selected_symbol:x.low_volume_watch_rotation_selected_symbol,
      deep_scan_offset_zero:x.eul.selected_in_deep_scan_at_rotation_offset_zero
    }))
  };
  const eulAtAllTimes=snapshots.every(x=>x.eul.present_in_point_in_time_rows);
  const fetchCoverageComplete=failed.length===0&&integrityIssues.length===0;
  const report={
    schema:'RADARX_BUILD224_EUL_FULL_MARKET_COMPETITION_REPLAY_V1',
    status:fetchCoverageComplete&&eulAtAllTimes&&noHistory.length===0
      ?'FULL_CURRENT_UNIVERSE_CANDIDATE_REPLAY'
      :fetchCoverageComplete&&eulAtAllTimes
        ?'RECONSTRUCTED_WITH_SYMBOLS_WITHOUT_HISTORICAL_CANDLES'
        :'INCOMPLETE_OR_EUL_NOT_PRESENT',
    decision:'NO_PRODUCTION_OR_PROFITABILITY_CLAIM',
    market:'BINANCE_SPOT_USDT',
    data_source:'BINANCE_PUBLIC_SPOT_EXCHANGE_INFO_AND_1M_KLINES',
    exchange_info_reference:'CURRENT_EXCHANGE_INFO_PROJECTED_BACK_TO_HISTORICAL_DATE',
    exchange_info_retrieved_at_utc:iso(Date.now()),
    event_reference_utc:'2026-11-30T00:00:00.000Z',
    raw_market_candle_sha256:allHash.digest('hex'),
    collection:{
      current_spot_usdt_pairs:fullUniverse.length,
      current_monitor_candidate_pairs:universe.length,
      historical_candles_downloaded:downloadedCandleTotal,
      kline_pages:pageTotal,
      symbols_with_any_historical_candles:marketCandles.size,
      fetch_failed_total:failed.length,
      no_historical_data_total:noHistory.length,
      candle_integrity_issue_total:integrityIssues.length,
      failed_symbols:failed.slice(0,50),
      symbols_without_historical_candles:noHistory.slice(0,50),
      candle_integrity_issues:integrityIssues.slice(0,50),
      snapshot_coverage:pointInTimeTotals,
      all_fetches_succeeded:fetchCoverageComplete
    },
    replay_method:{
      rolling_ticker_method:'SUM_CLOSED_1M_QUOTE_VOLUME_AND_TRADE_COUNT_OVER_TRAILING_24H_OR_SINCE_LISTING',
      activity_baselines:'TWO_RECONSTRUCTED_24H_TICKER_SNAPSHOTS_60_SECONDS_APART',
      scanner_selection:'PRODUCTION_rankPreMoveTickerRows_WITH_BUILD224_HOSTED_DEFAULTS',
      scan_limit:SCAN_LIMIT,pinned_fraction:PINNED_FRACTION,
      activity_priority_limit:ACTIVITY_PRIORITY_LIMIT,
      rotation_offset:0,
      low_volume_watch_rotation_policy:'ROTATE_ACROSS_TOP_FOUR_QUALIFIED_LOW_VOLUME_ACTIVITY_CANDIDATES',
      low_volume_watch_rotation_cycle_assumption:'ONE_MINUTE_PER_COMPLETED_CYCLE_IN_COUNTERFACTUAL_REPLAY',
      rotation_cursor_history:'NOT_ARCHIVED; ACTUAL_HISTORICAL_CURSOR_NOT_RECONSTRUCTED',
      market_competition_temporal_resolution:'EVERY_MINUTE_FROM_22_10_UTC_TO_23_59_UTC_BEFORE_EVENT_ONSET',
      price_inputs:'CLOSED_1M_CANDLES_ONLY',
      orderbook:'NOT_RECONSTRUCTED; THIS TEST EVALUATES_DISCOVERY_PRIORITY_ONLY'
    },
    eul_minute_by_minute_summary:eulMinuteSummary,
    snapshots,
    limits:{
      historical_exchange_info:'Binance does not provide an archived point-in-time exchangeInfo response here; symbols delisted before retrieval cannot be recovered, and current listed symbols are projected back.',
      point_in_time_ticker:'Ticker data is reconstructed from closed 1m candles, not exact sub-minute 24h ticker snapshots.',
      sub_minute_activity:'Not available; the replay is minute-aligned.',
      history_gaps:'Any failed fetch or continuity issue blocks a complete-universe conclusion.',
      orderbook_depth:'Historical bid/ask depth and liquidity-quality snapshots are unavailable; this cannot certify the historical buyer-absorption flag or phone alert.',
      entry_gate:'The independent 750,000 USDT entry/liquidity gate is unchanged.',
      model_scope:'This replay validates scanner discovery priority only; Smart Trader model cohort and profitability are not evaluated.',
      production_promotion:'Not allowed by this research replay.'
    }
  };
  const {writeFile,mkdir}=await import('node:fs/promises');
  const {dirname}=await import('node:path');
  await mkdir(dirname(OUTPUT),{recursive:true});
  await writeFile(OUTPUT,JSON.stringify(report,null,2)+'\n','utf8');
  console.log('EUL_MARKET_COMPETITION_SUMMARY='+JSON.stringify({
    status:report.status,
    collection:report.collection,
    eul_minute_by_minute_summary:eulMinuteSummary,
    raw_market_candle_sha256:report.raw_market_candle_sha256
  }));
  console.log('EUL_MARKET_COMPETITION_REPORT='+OUTPUT);
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  main().catch(error=>{
    console.error('EUL_MARKET_COMPETITION_FAILED',error?.stack||String(error));
    process.exitCode=1;
  });
}
