#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';
import {
  buildBottomMarketContext,
  buildPreMoveContext,
  aggregateClosed15mIntoHourly,
  buildPreMoveTickerActivitySignals,
  buildPreMoveWatchCandidates
} from '../market/universe-scanner.mjs';

const BASE='https://data-api.binance.vision';
const MINUTE=60_000;
const FIFTEEN=15*MINUTE;
const DAY=24*60*MINUTE;
const ONSET=Date.parse('2026-11-30T00:00:00Z');
const ONE_START=Date.parse('2026-11-28T20:00:00Z');
const ONE_END=Date.parse('2026-11-30T01:30:00Z');
const FIFTEEN_START=Date.parse('2026-11-27T22:00:00Z');
const FIFTEEN_END=Date.parse('2026-11-30T01:30:00Z');
const OUTPUT=resolve(process.argv[2]||'artifacts/eul-historical-replay/report.json');

const sha256=value=>createHash('sha256').update(value).digest('hex');
const sleep=ms=>new Promise(resolveSleep=>setTimeout(resolveSleep,ms));
const iso=value=>new Date(value).toISOString();
const finite=value=>Number.isFinite(Number(value));
function cleanCandle(row,intervalMs){
  return {
    openTime:Number(row[0]),open:Number(row[1]),high:Number(row[2]),low:Number(row[3]),
    close:Number(row[4]),volume:Number(row[5]),closeTime:Number(row[6]),
    quoteVolume:Number(row[7]),tradeCount:Number(row[8]),
    takerBuyBaseVolume:Number(row[9]),takerBuyQuoteVolume:Number(row[10]),
    closed:Number(row[6])<Date.now(),source:'BINANCE_PUBLIC_REST',
    interval_ms:intervalMs
  };
}
async function fetchKlines(symbol,interval,startTime,endTime,intervalMs){
  let cursor=startTime;
  let pages=0;
  const out=[];
  while(cursor<=endTime){
    const url=new URL(BASE+'/api/v3/klines');
    url.searchParams.set('symbol',symbol);
    url.searchParams.set('interval',interval);
    url.searchParams.set('startTime',String(cursor));
    url.searchParams.set('endTime',String(endTime));
    url.searchParams.set('limit','1000');
    let response=null,lastError=null;
    for(let attempt=0;attempt<5;attempt++){
      try{
        response=await fetch(url,{headers:{'accept':'application/json','user-agent':'RadarX-EUL-Historical-Replay/1.0'}});
      }catch(error){lastError=error;await sleep(500*(attempt+1));continue;}
      if(response.status===429){
        const retry=Number(response.headers.get('retry-after'));
        await sleep(Number.isFinite(retry)&&retry>0?retry*1000:2000*(attempt+1));
        continue;
      }
      if(response.status>=500){await sleep(500*(attempt+1));continue;}
      break;
    }
    if(!response)throw new Error('BINANCE_FETCH_FAILED:'+symbol+':'+interval+':'+String(lastError?.message||lastError));
    if(response.status===451)throw new Error('BINANCE_GEO_RESTRICTION_451');
    if(response.status===418)throw new Error('BINANCE_IP_BAN_418');
    if(!response.ok)throw new Error('BINANCE_HTTP_'+response.status+':'+symbol+':'+interval);
    const payload=await response.json();
    if(!Array.isArray(payload))throw new Error('BINANCE_KLINES_INVALID:'+symbol+':'+interval);
    if(!payload.length)break;
    for(const row of payload){
      if(!Array.isArray(row)||row.length<11)throw new Error('BINANCE_KLINE_ROW_INVALID');
      const candle=cleanCandle(row,intervalMs);
      if(candle.openTime>=startTime&&candle.openTime<=endTime)out.push(candle);
    }
    pages++;
    const lastOpen=Number(payload.at(-1)?.[0]);
    if(!Number.isFinite(lastOpen)||lastOpen<cursor)throw new Error('BINANCE_KLINE_PAGINATION_STALLED:'+symbol+':'+interval);
    cursor=lastOpen+intervalMs;
    if(payload.length<1000)break;
    await sleep(80);
    if(pages>10)throw new Error('BINANCE_KLINE_PAGE_LIMIT_EXCEEDED:'+symbol+':'+interval);
  }
  const unique=new Map(out.map(row=>[row.openTime,row]));
  return {candles:[...unique.values()].sort((a,b)=>a.openTime-b.openTime),pages};
}
function assertContiguous(rows,start,end,intervalMs,label){
  const expectedCount=Math.floor((end-start)/intervalMs)+1;
  const mismatch=rows.findIndex((row,index)=>Number(row.openTime)!==start+index*intervalMs);
  if(rows.length!==expectedCount||mismatch>=0){
    const index=mismatch>=0?mismatch:Math.min(rows.length,expectedCount);
    throw new Error('HISTORICAL_KLINE_GAP_OR_COUNT_MISMATCH:'+label+
      ':expected='+expectedCount+':actual='+rows.length+
      ':first_bad_index='+index+
      ':actual_open='+(rows[index]?.openTime??null)+
      ':expected_open='+(start+index*intervalMs));
  }
  return {status:'CONTIGUOUS',expected_count:expectedCount,actual_count:rows.length,
    start:iso(start),end:iso(end),interval_ms:intervalMs};
}
function closedThrough(rows,at){
  return rows.filter(row=>row.closed===true&&row.closeTime<at).sort((a,b)=>a.openTime-b.openTime);
}
function rollingTicker(oneMinute,at){
  const rows=closedThrough(oneMinute,at).filter(row=>row.openTime>=at-DAY).slice(-1440);
  if(rows.length!==1440)return null;
  const first=rows[0],last=rows.at(-1);
  const quoteVolume24h=rows.reduce((sum,row)=>sum+row.quoteVolume,0);
  const tradeCount24h=rows.reduce((sum,row)=>sum+row.tradeCount,0);
  if(![quoteVolume24h,tradeCount24h,last?.close,first?.open].every(Number.isFinite)||first.open<=0)return null;
  return {
    symbol:'EULUSDT',
    lastPrice:last.close,
    highPrice24h:Math.max(...rows.map(row=>row.high)),
    lowPrice24h:Math.min(...rows.map(row=>row.low)),
    quoteVolume24h,
    tradeCount24h,
    priceChange24h:(last.close/first.open-1)*100,
    captured_at:at
  };
}
function activityAt(oneMinute,at){
  const current=rollingTicker(oneMinute,at);
  const latest=rollingTicker(oneMinute,at-MINUTE);
  const older=rollingTicker(oneMinute,at-2*MINUTE);
  if(!current||!latest||!older)return {ticker:current,signal:null,complete:false};
  const baseline={version:1,snapshots:[
    {captured_at:at-MINUTE,rows:{EULUSDT:{
      quote_volume_24h:latest.quoteVolume24h,trade_count_24h:latest.tradeCount24h
    }}},
    {captured_at:at-2*MINUTE,rows:{EULUSDT:{
      quote_volume_24h:older.quoteVolume24h,trade_count_24h:older.tradeCount24h
    }}}
  ]};
  const signals=buildPreMoveTickerActivitySignals([current],baseline,at);
  return {ticker:current,signal:signals.get('EULUSDT')||null,complete:true};
}
function adenSessionStart(now){
  const local=new Date(now+3*60*MINUTE);
  let start=Date.UTC(local.getUTCFullYear(),local.getUTCMonth(),local.getUTCDate(),1,0,0,0);
  if(now<start)start-=DAY;
  return start;
}
function btcSessionReturn(btc15,now){
  const start=adenSessionStart(now);
  const rows=closedThrough(btc15,now).filter(row=>row.openTime>=start);
  if(!rows.length||!(rows[0].open>0))return null;
  return (rows.at(-1).close/rows[0].open-1)*100;
}
function summarizeContext(ticker,pre,bottom,at,activity){
  return {
    at:iso(at),
    price:Number(ticker.lastPrice),
    quote_volume_24h_usdt:Math.round(ticker.quoteVolume24h*100)/100,
    trade_count_24h:Math.round(ticker.tradeCount24h),
    change_24h_pct:Math.round(ticker.priceChange24h*1000)/1000,
    activity_score:activity?.score??null,
    volume_acceleration_ratio:activity?.volume_acceleration_ratio??null,
    trade_acceleration_ratio:activity?.trade_acceleration_ratio??null,
    pre_move_score:pre.score,
    stage:pre.stage,
    already_moved:pre.already_moved,
    evidence_complete:pre.evidence_complete,
    flow_transition_confirmed:pre.flow_transition_confirmed,
    price_window_valid:pre.price_window_valid,
    structure_gate_passed:pre.structure_gate_passed,
    session_return_pct:pre.session_return_pct,
    one_hour_return_pct:pre.one_hour_return_pct,
    volume_acceleration:pre.volume_acceleration,
    trade_acceleration:pre.trade_acceleration,
    taker_buy_ratio:pre.taker_buy_ratio,
    taker_buy_acceleration:pre.taker_buy_acceleration,
    mean_close_location:pre.mean_close_location,
    squeeze:pre.components?.squeeze,
    structure:pre.components?.structure,
    buying_pressure:pre.components?.buying_pressure,
    bottom_metrics:bottom.metrics
  };
}
async function main(){
  console.log('EUL_HISTORICAL_REPLAY_START '+JSON.stringify({
    symbol:'EULUSDT',onset:iso(ONSET),one_minute:{start:iso(ONE_START),end:iso(ONE_END)},
    fifteen_minute:{start:iso(FIFTEEN_START),end:iso(FIFTEEN_END)}
  }));
  const one=await fetchKlines('EULUSDT','1m',ONE_START,ONE_END,MINUTE);
  const eul15=await fetchKlines('EULUSDT','15m',FIFTEEN_START,FIFTEEN_END,FIFTEEN);
  const btc15=await fetchKlines('BTCUSDT','15m',FIFTEEN_START,FIFTEEN_END,FIFTEEN);
  const coverage={
    eul_1m:assertContiguous(one.candles,ONE_START,ONE_END,MINUTE,'EULUSDT_1M'),
    eul_15m:assertContiguous(eul15.candles,FIFTEEN_START,FIFTEEN_END,FIFTEEN,'EULUSDT_15M'),
    btc_15m:assertContiguous(btc15.candles,FIFTEEN_START,FIFTEEN_END,FIFTEEN,'BTCUSDT_15M')
  };
  const rawDigest=sha256(JSON.stringify({
    eul_1m:one.candles.map(x=>[x.openTime,x.open,x.high,x.low,x.close,x.volume,x.quoteVolume,x.tradeCount,x.takerBuyBaseVolume]),
    eul_15m:eul15.candles.map(x=>[x.openTime,x.open,x.high,x.low,x.close,x.volume,x.quoteVolume,x.tradeCount,x.takerBuyBaseVolume]),
    btc_15m:btc15.candles.map(x=>[x.openTime,x.open,x.high,x.low,x.close,x.volume,x.quoteVolume,x.tradeCount,x.takerBuyBaseVolume])
  }));
  const minuteSamples=[];
  let firstActivity=null,firstLowVolumeActivity=null;
  for(let at=Date.parse('2026-11-29T22:00:00Z');at<=ONE_END;at+=MINUTE){
    const value=activityAt(one.candles,at);
    if(!value.complete)continue;
    const row={
      at:iso(at),price:value.ticker.lastPrice,
      move_from_0686_pct:(value.ticker.lastPrice/0.686-1)*100,
      quote_volume_24h_usdt:value.ticker.quoteVolume24h,
      activity_score:value.signal?.score??null,
      volume_acceleration_ratio:value.signal?.volume_acceleration_ratio??null,
      trade_acceleration_ratio:value.signal?.trade_acceleration_ratio??null
    };
    if(value.signal){
      if(!firstActivity)firstActivity=row;
      if(value.ticker.quoteVolume24h>=300_000&&value.ticker.quoteVolume24h<750_000&&!firstLowVolumeActivity)
        firstLowVolumeActivity=row;
      minuteSamples.push(row);
    }
  }
  const fifteenSamples=[];
  let firstCounterfactualWatch=null;
  let firstStrictWatch=null;
  for(let at=Date.parse('2026-11-29T20:00:00Z');at<=ONE_END;at+=FIFTEEN){
    const now=at-1;
    const ticker=rollingTicker(one.candles,at);
    if(!ticker)continue;
    ticker.dataQuality=100;
    const eulClosed=closedThrough(eul15.candles,at);
    const btcClosed=closedThrough(btc15.candles,at);
    const hourly=aggregateClosed15mIntoHourly(eulClosed,now);
    const btcReturn=btcSessionReturn(btc15.candles,at);
    const series={'4h':[],'1h':hourly,'15m':eulClosed};
    const bottom=buildBottomMarketContext(series,ticker,now,{book:null,liquidity:null});
    const pre=buildPreMoveContext(series,ticker,now,bottom,{marketMedianReturn:null,btcReturn});
    const activity=activityAt(one.candles,at).signal;
    const watchInput={
      symbol:'EULUSDT',last_price:ticker.lastPrice,price_change_24h:ticker.priceChange24h,
      quote_volume_24h:ticker.quoteVolume24h,liquidity_quality:null,data_quality:100,
      ticker_activity:activity,risk_flags:[],
      data_status:{candle_data_valid:true,data_stale:false,data_valid:false,
        volume_gate_pass:ticker.quoteVolume24h>=750_000,last_error:null},
      pre_move_context:pre
    };
    const strictWatch=buildPreMoveWatchCandidates([watchInput],{minScore:40});
    // Counterfactual only: checks whether every candle/flow condition would pass
    // if historical book quality had been >=65. No such book archive is available.
    const counterfactual=buildPreMoveWatchCandidates([{
      ...watchInput,liquidity_quality:65
    }],{minScore:40});
    const sample=summarizeContext(ticker,pre,bottom,at,activity);
    sample.historical_orderbook='UNAVAILABLE';
    sample.strict_watch_with_unknown_book=strictWatch.length>0;
    sample.strict_watch_stage=strictWatch[0]?.pre_move_context?.stage??null;
    sample.strict_watch_actionable=strictWatch[0]?.pre_move_context?.actionable??null;
    sample.strict_watch_alert_eligible=strictWatch[0]?.alert_eligible??null;
    sample.strict_watch_reasons=strictWatch[0]?.watch_reason_codes??[];
    sample.strict_watch_special_absorption=strictWatch[0]?.pre_move_context?.strong_buyer_absorption_monitor_only===true;
    sample.counterfactual_watch_if_book_quality_ge_65=counterfactual.length>0;
    sample.counterfactual_special_absorption=counterfactual.some(row=>
      row.pre_move_context?.strong_buyer_absorption_monitor_only===true
    );
    sample.counterfactual_watch_reasons=counterfactual[0]?.watch_reason_codes??[];
    fifteenSamples.push(sample);
    if(counterfactual.length&&!firstCounterfactualWatch)firstCounterfactualWatch=sample;
    if(strictWatch.length&&!firstStrictWatch)firstStrictWatch=sample;
  }
  const beforeOnset=minuteSamples.filter(x=>Date.parse(x.at)<ONSET);
  const atOrAfterOnset=minuteSamples.filter(x=>Date.parse(x.at)>=ONSET);
  const firstLowVolumeActivityAt=Date.parse(firstLowVolumeActivity?.at||'');
  const firstWatchAfterLowVolumeActivity=fifteenSamples.find(x=>
    Number.isFinite(firstLowVolumeActivityAt)&&Date.parse(x.at)>=firstLowVolumeActivityAt&&
    x.strict_watch_with_unknown_book===true
  )??null;
  const firstSpecialAbsorptionAfterLowVolumeActivity=fifteenSamples.find(x=>
    Number.isFinite(firstLowVolumeActivityAt)&&Date.parse(x.at)>=firstLowVolumeActivityAt&&
    x.counterfactual_special_absorption===true
  )??null;
  const report={
    schema:'RADARX_BUILD224_EUL_HISTORICAL_PREMOVE_REPLAY_V1',
    status:'METRICS_ONLY_NO_PROMOTION',
    symbol:'EULUSDT',market:'BINANCE_SPOT',
    event_onset_reference_utc:iso(ONSET),
    source:'BINANCE_PUBLIC_REST_KLINES',
    data_sha256:rawDigest,
    collection:{
      eul_1m_count:one.candles.length,eul_1m_pages:one.pages,
      eul_15m_count:eul15.candles.length,eul_15m_pages:eul15.pages,
      btc_15m_count:btc15.candles.length,btc_15m_pages:btc15.pages,
      requested_1m_start:iso(ONE_START),requested_1m_end:iso(ONE_END),
      requested_15m_start:iso(FIFTEEN_START),requested_15m_end:iso(FIFTEEN_END),
      continuity:coverage
    },
    activity_reconstruction:{
      method:'MINUTE_ALIGNED_ROLLING_24H_SUM_OF_1440_CLOSED_1M_CANDLES',
      baseline_snapshots_separated_by_60_SECONDS:true,
      minute_aligned_rolling_24h_quote_turnover_reconstructed:true,
      sub_minute_ticker_precision_available:false,
      signal_count_before_onset:beforeOnset.length,
      signal_count_at_or_after_onset:atOrAfterOnset.length,
      first_signal:firstActivity,
      first_signal_while_300k_to_750k:firstLowVolumeActivity,
      first_signal_before_onset:beforeOnset[0]??null,
      first_signal_at_or_after_onset:atOrAfterOnset[0]??null,
      signals:minuteSamples
    },
    candle_replay:{
      sample_count:fifteenSamples.length,
      first_counterfactual_any_watch_if_book_quality_ge_65:firstCounterfactualWatch,
      first_watch_without_historical_book:firstStrictWatch,
      first_watch_after_low_volume_activity_priority:firstWatchAfterLowVolumeActivity,
      first_counterfactual_special_absorption_after_low_volume_activity:firstSpecialAbsorptionAfterLowVolumeActivity,
      samples:fifteenSamples
    },
    historical_orderbook:{
      status:'UNAVAILABLE',
      consequence:'Actual low-volume WATCH_EARLY pass cannot be certified without historical bid/ask depth and liquidity-quality snapshots. Counterfactual results are not counted as a detection.',
    },
    limits:{
      live_universe_competition:'NOT_RECONSTRUCTED',
      historical_depth:'NOT_AVAILABLE_FROM_KLINES',
      no_future_candle_used:true,
      no_live_orders:true,
      production_promotion_allowed:false
    }
  };
  await mkdir(dirname(OUTPUT),{recursive:true});
  await writeFile(OUTPUT,JSON.stringify(report,null,2)+'\n','utf8');
  console.log('EUL_HISTORICAL_REPLAY_DETAIL='+JSON.stringify(report));
  console.log('EUL_HISTORICAL_REPLAY_REPORT='+OUTPUT);
}
main().catch(error=>{
  console.error('EUL_HISTORICAL_REPLAY_FAILED',error?.stack||String(error));
  process.exitCode=1;
});
