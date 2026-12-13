import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {aggregateFiveMinuteCandles, normalizeHistoricalCandles, runHistoricalReplay} from '../core/historical-replay.mjs';
import {fetchAggregateTrades, validateEmptyHistoricalTradeCoverage, withHistoricalRateLimitRetry, historicalProfileRequirements, assessHistoricalProfileCoverage, buildCandidateShadowResult, attachHistoricalMoveOutcomeAnalysis, countExpectedClosedMinuteCandles, HISTORICAL_DETECTOR_PROFILES, qualifiesHighActivityStructurePendingShadow} from '../tools/historical-replay.mjs';


const MINUTE = 60_000;
const ORIGIN = Math.floor((Date.now() - 400 * MINUTE) / (5 * MINUTE)) * (5 * MINUTE);

test('high-activity historical watch shadow recognizes verified buyer flow while keeping liquidity and push explicitly unverified',()=>{
  const alert={
    // Deliberately a strict-trigger near-miss: the watch lane must preserve this
    // early setup when activity evidence is exceptional, without promoting entry.
    symbol:'GTCUSDT',eligible:false,data_stale:false,risk_flags:[],
    strong_move:{
      eligible:false,direction:'UP_SURGE',closed_candles_only:true,data_stale:false,
      score:95.9,data_quality:90,component_scores:{flash:95.9},risk_flags:[],
      metrics:{
        volume_ratio:6.05,trade_ratio:2.08,taker_buy_ratio:0.897,taker_buy_delta:0.371,
        flash_confirmations:4,return_1m:0.17,return_3m:0.35,micro_breakout:true,breakout_up:true
      }
    }
  };
  const ticker={priceChange24h:3.83,quoteVolume24h:1_926_000};
  assert.equal(qualifiesHighActivityStructurePendingShadow({
    alert,ticker,dataPolicy:{tradeCoverageComplete:true},minQuoteVolume24h:1_000_000
  }),true,'complete closed-candle + aggTrade evidence should produce a WATCH_ONLY shadow');
  assert.equal(alert.liquidity_quality,undefined,'no historical book/depth value is fabricated');
  assert.equal(qualifiesHighActivityStructurePendingShadow({
    alert,ticker,dataPolicy:{tradeCoverageComplete:false},minQuoteVolume24h:1_000_000
  }),false,'partial aggregate-trade coverage must not qualify');
  assert.equal(qualifiesHighActivityStructurePendingShadow({
    alert,ticker:{...ticker,priceChange24h:12.1},dataPolicy:{tradeCoverageComplete:true},minQuoteVolume24h:1_000_000
  }),false,'extended daily movement stays blocked');
  assert.equal(qualifiesHighActivityStructurePendingShadow({
    alert:{...alert,risk_flags:['TRAP_RISK']},ticker,dataPolicy:{tradeCoverageComplete:true},minQuoteVolume24h:1_000_000
  }),false,'explicit hard risk still blocks the early watch');
  assert.equal(qualifiesHighActivityStructurePendingShadow({
    alert:{...alert,strong_move:{...alert.strong_move,metrics:{...alert.strong_move.metrics,volume_ratio:2.99}}},
    ticker,dataPolicy:{tradeCoverageComplete:true},minQuoteVolume24h:1_000_000
  }),false,'weak volume must not pass through the high-activity exception');
  assert.equal(qualifiesHighActivityStructurePendingShadow({
    alert:{...alert,strong_move:{...alert.strong_move,metrics:{...alert.strong_move.metrics,breakout_up:false,micro_breakout:false,return_1m:0,return_3m:0}}},
    ticker,dataPolicy:{tradeCoverageComplete:true},minQuoteVolume24h:1_000_000
  }),false,'strong flow without emerging price structure remains blocked');
});

test('historical replay preserves metrics from radar-specific analysis objects, not only strong_move alerts',()=>{
  const rows=candles(300);
  const source=rows[200];
  const replay=runHistoricalReplay({
    symbol:'IOSTUSDT',
    oneMinuteCandles:rows,
    aggTrades:syntheticTrades(rows),
    startTime:source.openTime,
    endTime:source.closeTime,
    outcomeHorizonMs:0,
    tradeCoverageComplete:true,
    allowCandleOnlyFallback:true,
    evaluate(){
      return {
        accepted:false,
        candidate_detected:true,
        candidate_mode:'LIQUIDITY_ABSORPTION_RADAR_CANDIDATE_SHADOW',
        candidate_eligible:true,
        alert:{
          symbol:'IOSTUSDT',
          radar:'LIQUIDITY_ABSORPTION_RADAR',
          eligible:true,
          data_quality:90,
          closed_candles_only:true,
          analysis:{
            eligible:false,
            score:69.9,
            metrics:{
              absorption_score:84.2,
              depth_imbalance:0.32,
              spread_bps:4.2,
              taker_buy_ratio:0.63,
              volume_ratio:2.4,
              net_move_pct:0.8,
              structure_score:77
            }
          }
        },
        reason_codes:['CANDLE_ONLY_MICROSTRUCTURE_PROXY']
      };
    }
  });
  assert.equal(replay.steps.length,1);
  const row=replay.steps[0];
  assert.equal(row.candidate_detected,true);
  assert.equal(row.profile_metrics_source,'alert.profile_analysis.metrics');
  assert.equal(row.signal_metrics.volume_ratio,2.4);
  assert.equal(row.signal_metrics.taker_buy_ratio_1m_3m,0.63);
  assert.equal(row.market_evidence.spread_bps,4.2);
  assert.equal(row.profile_metrics.absorption_score,84.2);
  assert.equal(row.profile_metrics.depth_imbalance,0.32);
  assert.equal(row.profile_metrics.net_move_pct,0.8);
  assert.equal(row.profile_metrics.structure_score,77);
  assert.equal(row.market_evidence.liquidity_quality,null,
    'profile metrics must not be misrepresented as historical order-book liquidity quality');
});

test('historical replay normalizes Falcon Eye Bollinger, ATR, momentum and relative-strength metrics',()=>{
  const rows=candles(300);
  const source=rows[205];
  const replay=runHistoricalReplay({
    symbol:'IOSTUSDT',
    oneMinuteCandles:rows,
    aggTrades:syntheticTrades(rows),
    startTime:source.openTime,
    endTime:source.closeTime,
    outcomeHorizonMs:0,
    tradeCoverageComplete:true,
    allowCandleOnlyFallback:true,
    evaluate(){
      return {
        accepted:false,
        candidate_detected:true,
        candidate_mode:'FALCON_EYE_RADAR_CANDIDATE_SHADOW',
        candidate_eligible:true,
        alert:{
          symbol:'IOSTUSDT',
          radar:'FALCON_EYE_RADAR',
          eligible:true,
          data_quality:90,
          closed_candles_only:true,
          analysis:{
            eligible:true,
            score:78.9,
            metrics:{
              return_1m:0.18,
              return_3m:0.43,
              volume_ratio:3.4,
              trade_ratio:2.1,
              taker_buy_ratio:0.67,
              bollinger_width:0.013,
              bollinger_ratio:1.4,
              atr_ratio:1.25,
              efficiency_ratio:0.68,
              vwap_distance_pct:0.35,
              relative_strength_15m_spread_pct:0.72,
              relative_strength_5m_spread_pct:0.44
            }
          }
        },
        reason_codes:['HISTORICAL_CANDIDATE_DETECTED']
      };
    }
  });
  const row=replay.steps[0];
  assert.equal(row.profile_metrics_source,'alert.profile_analysis.metrics');
  assert.equal(row.signal_metrics.return_1m_pct,0.18);
  assert.equal(row.signal_metrics.return_3m_pct,0.43);
  assert.equal(row.signal_metrics.bb_expansion_ratio,1.4);
  assert.equal(row.signal_metrics.atr_ratio,1.25);
  assert.equal(row.signal_metrics.efficiency_ratio,0.68);
  assert.equal(row.signal_metrics.vwap_distance_pct,0.35);
  assert.equal(row.market_evidence.relative_strength_vs_market_pct,0.72);
  assert.equal(row.profile_metrics.bollinger_ratio,1.4);
  assert.equal(row.market_evidence.liquidity_quality,null);
  assert.equal(row.profile_orderbook_historical_available,null,
    'no order-book group and no explicit archive claim means unknown, not available');
});

test('historical replay preserves grouped Whale, Kahir and Rotation-Lag analysis evidence',()=>{
  const rows=candles(300);
  const source=rows[210];
  const run=(symbol,alert,limits=[])=>runHistoricalReplay({
    symbol,oneMinuteCandles:rows,aggTrades:syntheticTrades(rows),
    startTime:source.openTime,endTime:source.closeTime,
    outcomeHorizonMs:0,tradeCoverageComplete:true,allowCandleOnlyFallback:true,
    evaluate:()=>({
      accepted:false,candidate_detected:true,candidate_mode:symbol+'_CANDIDATE_SHADOW',
      candidate_eligible:true,alert,
      notificationGate:{eligible:null,failures:limits}
    })
  }).steps[0];

  const whale=run('WHALEUSDT',{
    symbol:'WHALEUSDT',radar:'WHALE_ACCUMULATION_RADAR',eligible:true,data_quality:90,
    analysis:{
      eligible:false,score:82,confirmation_count:9,confirmation_total:16,
      large_prints:{score:88,largeCount:6,largeBuyRatio:0.71,largeNotionalRatio:0.18,repeatBuyScore:79},
      candle_flow:{volumeRatio:2.1,takerBuyRatio:0.64,absorptionScore:74,higherLowScore:68},
      orderbook:{spreadBps:null,nearBid:0,nearAsk:0,nearImbalance:0,midImbalance:0,totalNear:0},
      orderbook_persistence:{score:50,has_previous:false},
      price_context:{price:1.2,price_change_24h:1.4,five_minute_move_pct:0.25,quiet_24h:true,not_extended:true},
      support_score:65,stability_score:79
    }
  },['HISTORICAL_ORDERBOOK_UNAVAILABLE','LIVE_PUSH_GATE_NOT_SIMULATED']);
  assert.equal(whale.profile_metrics_source,'alert.profile_analysis.groups');
  assert.equal(whale.signal_metrics.volume_ratio,2.1);
  assert.equal(whale.signal_metrics.taker_buy_ratio_1m_3m,0.64);
  assert.equal(whale.signal_metrics.independent_confirmations,9);
  assert.equal(whale.signal_metrics.flash_score,null,
    'large-print score must not be mislabeled as the Strong Move flash score');
  assert.equal(whale.signal_metrics.flash_confirmations,null,
    'large print count must not be mislabeled as flash confirmations');
  assert.equal(whale.signal_metrics.large_print_score,88);
  assert.equal(whale.signal_metrics.large_print_count,6);
  assert.equal(whale.signal_metrics.large_print_buy_ratio,0.71);
  assert.equal(whale.signal_metrics.large_print_notional_ratio,0.18);
  assert.equal(whale.signal_metrics.absorption_score,74);
  assert.equal(whale.signal_metrics.support_score,65);
  assert.equal(whale.profile_metric_groups.large_prints.largeBuyRatio,0.71);
  assert.equal(whale.profile_metric_groups.candle_flow.absorptionScore,74);
  assert.equal(whale.profile_orderbook_historical_available,false);
  assert.ok(whale.profile_evidence_limitations.includes('HISTORICAL_ORDERBOOK_UNAVAILABLE'));
  assert.equal(whale.market_evidence.liquidity_quality,null);

  const kahir=run('KAHIRUSDT',{
    symbol:'KAHIRUSDT',radar:'KAHIR_RADAR',eligible:true,data_quality:90,
    kahir_analysis:{
      eligible:true,score:84,confirmation_count:7,
      metrics:{
        one_minute_return_pct:0.24,five_minute_return_pct:0.61,
        one_minute_z:2.1,five_minute_z:1.8,volume_ratio:1.9,trade_ratio:1.5,
        atr_ratio:1.2,efficiency:0.63,range_acceptance_pct:76,
        persistence_score:82,self_acceleration_pct:0.27,
        relative_acceleration_bps:4.2,market_velocity_bps:1.1
      },
      algorithms:{PARTICIPATION_REGIME:{volume_ratio:1.9,trade_ratio:1.5}}
    }
  });
  assert.equal(kahir.profile_metrics_source,'alert.profile_analysis.metrics');
  assert.equal(kahir.signal_metrics.return_1m_pct,0.24);
  assert.equal(kahir.signal_metrics.return_5m_pct,0.61);
  assert.equal(kahir.signal_metrics.efficiency_ratio,0.63);
  assert.equal(kahir.signal_metrics.range_acceptance_pct,76);
  assert.equal(kahir.signal_metrics.persistence_score,82);
  assert.equal(kahir.signal_metrics.relative_acceleration_bps,4.2);
  assert.equal(kahir.profile_metric_groups.algorithms.PARTICIPATION_REGIME.volume_ratio,1.9);

  const rotation=run('ROTUSDT',{
    symbol:'ROTUSDT',radar:'ROTATION_LAG_RADAR',eligible:true,data_quality:90,
    rotation:{
      eligible:true,watch_eligible:false,score:79,confirmations:5,
      metrics:{
        return_15m:0.3,return_30m:0.85,return_60m:1.2,return_2h:1.8,
        market_return_15m:0.1,relative_30m_pct:0.5,relative_2h_pct:0.9,
        volume_ratio:1.7,trade_ratio:1.4,taker_buy_ratio:0.66,taker_buy_delta:0.12,
        range_ratio:0.7,vwap_distance_pct:0.3,close_location_pct:82,
        value_acceptance_score:75,path_persistence:84,resilience_score:79
      },
      component_scores:{lag:81,resilience:79,silent_volume:72}
    }
  });
  assert.equal(rotation.profile_metrics_source,'alert.profile_analysis.metrics');
  assert.equal(rotation.signal_metrics.return_15m_pct,0.3);
  assert.equal(rotation.signal_metrics.return_3m_pct,null);
  assert.equal(rotation.signal_metrics.taker_buy_ratio_1m_3m,0.66);
  assert.equal(rotation.market_evidence.relative_strength_vs_market_pct,0.5);
  assert.equal(rotation.profile_metric_groups.component_scores.lag,81);
});

test('CLI replay window count excludes the next candle that has not closed',()=>{
  const start=Date.UTC(2024,10,6,0,0,0,0);
  const nextOpen=Date.UTC(2024,10,6,6,0,0,0);
  const lastClose=nextOpen-1;
  assert.equal(countExpectedClosedMinuteCandles(start,nextOpen),360);
  assert.equal(countExpectedClosedMinuteCandles(start,lastClose),360);
  assert.equal(countExpectedClosedMinuteCandles(start,start),0);
  assert.equal(countExpectedClosedMinuteCandles(start+MINUTE-1,start+MINUTE-1),1);
  assert.throws(()=>countExpectedClosedMinuteCandles(nextOpen,start),/INVALID_CLOSED_CANDLE_WINDOW/);
});

test('historical market median uses only contiguous closed peer candles and excludes the target coin',()=>{
  const sessionStart=Date.UTC(2024,10,6,1,0,0,0);
  const makeSeries=movePct=>{
    const out=[];let last=100;
    for(let i=0;i<20;i++){
      const open=i===0?100:last;
      const close=i===0?100*(1+movePct/100):open;
      out.push({openTime:sessionStart+i*MINUTE,closeTime:sessionStart+(i+1)*MINUTE-1,
        open,high:Math.max(open,close)*1.001,low:Math.min(open,close)*0.999,close,
        volume:100,quoteVolume:1000,tradeCount:10,takerBuyBaseVolume:55,closed:true});
      last=close;
    }
    return out;
  };
  const target=makeSeries(50);
  const cohort={TARGETUSDT:target,PEER1USDT:makeSeries(1),PEER2USDT:makeSeries(2),PEER3USDT:makeSeries(3),
    PEER4USDT:makeSeries(4),PEER5USDT:makeSeries(5),PEER6USDT:makeSeries(6)};
  // Three peers spike only after the first decision; future prices must not leak backward.
  for(const peer of ['PEER4USDT','PEER5USDT','PEER6USDT']){
    for(const row of cohort[peer].filter(x=>x.openTime>=sessionStart+6*MINUTE)){
      row.open=1000;row.high=1001;row.low=999;row.close=1000;
    }
  }
  const seen=[];
  runHistoricalReplay({symbol:'TARGETUSDT',oneMinuteCandles:target,marketCohortCandles:cohort,
    startTime:sessionStart+5*MINUTE,endTime:sessionStart+8*MINUTE,
    outcomeEndTime:sessionStart+15*MINUTE,outcomeHorizonMs:0,allowCandleOnlyFallback:true,
    evaluate(input){seen.push({median:input.marketMedianReturnPct,count:input.marketMedianSampleCount,source:input.marketMedianSource});return {accepted:false,reason_codes:['MEDIAN_TEST']};}
  });
  assert.ok(seen.length>0);
  assert.equal(seen[0].source,'HISTORICAL_REQUESTED_SPOT_COHORT_MEDIAN');
  assert.equal(seen[0].count,6);
  assert.ok(Math.abs(seen[0].median-3.5)<0.00001,'target movement and future peer data must not leak into the historical median');
});

test('historical median accepts four contiguous peers when the requested replay cohort has five symbols',()=>{
  const sessionStart=Date.UTC(2024,10,6,1,0,0,0);
  const makeSeries=movePct=>{
    const out=[];let last=100;
    for(let i=0;i<20;i++){
      const open=i===0?100:last;
      const close=i===0?100*(1+movePct/100):open;
      out.push({openTime:sessionStart+i*MINUTE,closeTime:sessionStart+(i+1)*MINUTE-1,
        open,high:Math.max(open,close)*1.001,low:Math.min(open,close)*0.999,close,
        volume:100,quoteVolume:1000,tradeCount:10,takerBuyBaseVolume:55,closed:true});
      last=close;
    }
    return out;
  };
  const cohort={TARGETUSDT:makeSeries(25),PEER1USDT:makeSeries(1),PEER2USDT:makeSeries(2),
    PEER3USDT:makeSeries(3),PEER4USDT:makeSeries(4)};
  const seen=[];
  runHistoricalReplay({symbol:'TARGETUSDT',oneMinuteCandles:cohort.TARGETUSDT,marketCohortCandles:cohort,
    startTime:sessionStart+5*MINUTE,endTime:sessionStart+6*MINUTE,
    outcomeEndTime:sessionStart+12*MINUTE,outcomeHorizonMs:0,allowCandleOnlyFallback:true,
    evaluate(input){seen.push({median:input.marketMedianReturnPct,count:input.marketMedianSampleCount,
      minimum:input.marketMedianMinimumPeerCount,source:input.marketMedianSource});return {accepted:false,reason_codes:['MEDIAN_TEST']};}
  });
  assert.ok(seen.length>0);
  assert.equal(seen[0].source,'HISTORICAL_REQUESTED_SPOT_COHORT_MEDIAN');
  assert.equal(seen[0].count,4);
  assert.equal(seen[0].minimum,4);
  assert.ok(Math.abs(seen[0].median-2.5)<0.00001);
});

test('04:00 Asia/Aden first decision is a documented warm-up, then peer median becomes available from closed candles',()=>{
  const sessionStart=Date.UTC(2024,10,6,1,0,0,0);
  const makeSeries=(offset=0)=>{
    const rows=[];let price=100+offset;
    for(let i=-100;i<4;i++){
      const openTime=sessionStart+i*MINUTE;
      const open=price,close=open*(1+0.0001*(i+101));
      rows.push({openTime,closeTime:openTime+MINUTE-1,open,high:close*1.001,
        low:open*0.999,close,volume:100,quoteVolume:1000,tradeCount:10,
        takerBuyBaseVolume:55,takerBuyQuoteVolume:550,closed:true});
      price=close;
    }
    return rows;
  };
  const target=makeSeries(0);
  const cohort={
    TARGETUSDT:target,PEER1USDT:makeSeries(1),PEER2USDT:makeSeries(2),
    PEER3USDT:makeSeries(3),PEER4USDT:makeSeries(4),PEER5USDT:makeSeries(5),
    PEER6USDT:makeSeries(6)
  };
  const seen=[];
  const replay=runHistoricalReplay({
    symbol:'TARGETUSDT',oneMinuteCandles:target,aggTrades:syntheticTrades(target),
    marketCohortCandles:cohort,
    startTime:sessionStart-1,endTime:sessionStart+2*MINUTE-1,
    outcomeEndTime:sessionStart+3*MINUTE,outcomeHorizonMs:0,
    tradeCoverageComplete:true,
    evaluate(input){
      seen.push({
        now:input.now,source:input.marketMedianSource,
        warmup:input.marketMedianWarmup===true,
        median:input.marketMedianReturnPct,
        samples:input.marketMedianSampleCount
      });
      return {accepted:false,reason_codes:['SESSION_MEDIAN_WARMUP_TEST']};
    }
  });
  assert.equal(replay.steps.length,3);
  assert.equal(seen[0].now,sessionStart);
  assert.equal(seen[0].source,'UNAVAILABLE_SESSION_WARMUP');
  assert.equal(seen[0].warmup,true);
  assert.equal(seen[0].median,null);
  assert.equal(seen[0].samples,0);
  assert.equal(seen[1].source,'HISTORICAL_REQUESTED_SPOT_COHORT_MEDIAN');
  assert.equal(seen[1].warmup,false);
  assert.equal(seen[1].samples,6);
  assert.equal(replay.steps.filter(row=>row.market_median_source==='UNAVAILABLE_SESSION_WARMUP').length,1);
});

test('Early Move coverage accepts only the explicit Aden session warm-up and still rejects later missing peer medians',()=>{
  const requirements=historicalProfileRequirements('EARLY_MOVE_RADAR');
  const input={
    oneMinute:Array.from({length:requirements.base.oneMinute},()=>({closed:true})),
    fiveMinute:Array.from({length:requirements.base.fiveMinute},()=>({closed:true})),
    timeframes:Object.fromEntries(Object.entries(requirements.frames).map(([key,count])=>
      [key,Array.from({length:count},()=>({closed:true}))])),
    dataPolicy:{tradeCoverageComplete:false},
    marketMedianWarmup:true,
    marketMedianSource:'UNAVAILABLE_SESSION_WARMUP',
    marketMedianReturnPct:null,
    marketMedianSampleCount:0,
    marketMedianMinimumPeerCount:5
  };
  const coverage=Object.fromEntries(Object.entries(requirements.frames).map(([key,count])=>
    [key,{complete:true,rows:count}]));
  const warmupFailures=assessHistoricalProfileCoverage('EARLY_MOVE_RADAR',input,coverage);
  assert.ok(!warmupFailures.includes('HISTORICAL_MARKET_MEDIAN_UNAVAILABLE'),JSON.stringify(warmupFailures));

  const genuinelyMissing=assessHistoricalProfileCoverage('EARLY_MOVE_RADAR',{
    ...input,marketMedianWarmup:false,marketMedianSource:'UNAVAILABLE_INSUFFICIENT_CONTIGUOUS_PEERS'
  },coverage);
  assert.ok(genuinelyMissing.includes('HISTORICAL_MARKET_MEDIAN_UNAVAILABLE'));
});

test('historical replay passes only timeframe candles closed by the current decision timestamp',()=>{
  const rows=candles(240);
  const start=rows[180].openTime,end=rows[184].closeTime,observationEnd=rows[190].closeTime;
  const benchmark=[
    {openTime:rows[170].openTime,closeTime:rows[170].closeTime,open:1,high:1.1,low:.9,close:1.05,volume:10,closed:true},
    {openTime:rows[190].openTime,closeTime:rows[190].closeTime,open:1,high:1.2,low:.9,close:1.1,volume:10,closed:true}
  ];
  const replay=runHistoricalReplay({
    symbol:'TIMEUSDT',oneMinuteCandles:rows,aggTrades:syntheticTrades(rows),
    startTime:start,endTime:end,outcomeEndTime:observationEnd,outcomeHorizonMs:6*MINUTE,
    tradeCoverageComplete:true,timeframeCandles:{'15m':benchmark},
    evaluate(input){
      assert.ok(Object.values(input.timeframes).flat().every(c=>c.closeTime<=input.now),
        'future closed candles must be filtered before an evaluator receives the snapshot');
      return {accepted:false,reason_codes:['TIMEFRAME_SNAPSHOT_CHECK']};
    }
  });
  assert.ok(replay.steps.length>0);
  assert.ok(replay.steps.every(row=>row.input_max_candle_close_at<=row.timestamp));
});

test('replay coverage counts closed candles correctly when end is the next candle open boundary',()=>{
  const rows=candles(260);
  const start=rows[180].openTime;
  const end=rows[186].openTime;
  const replay=runHistoricalReplay({
    symbol:'BOUNDARYUSDT',
    oneMinuteCandles:rows,
    aggTrades:syntheticTrades(rows),
    startTime:start,
    endTime:end,
    outcomeHorizonMs:0,
    tradeCoverageComplete:true,
    evaluate(){return {accepted:false,reason_codes:['BOUNDARY_COVERAGE_TEST']};}
  });
  assert.equal(replay.steps.length,6);
  assert.equal(replay.data_quality.window_candles_expected,6);
  assert.equal(replay.data_quality.window_candles_observed,6);
  assert.equal(replay.data_quality.candle_fetch_complete,true,
    'a fully contiguous six-candle window must not fail by expecting the excluded next candle');
});

test('historical replay lists every canonical radar without network access',()=>{
  const script=resolve(dirname(fileURLToPath(import.meta.url)),'../tools/historical-replay.mjs');
  const run=spawnSync(process.execPath,[script,'--list-profiles'],{encoding:'utf8',timeout:10_000});
  assert.equal(run.status,0,run.stderr||run.stdout);
  const report=JSON.parse(run.stdout);
  assert.equal(report.profiles.length,12);
  assert.deepEqual(report.profiles.map(x=>x.profile),HISTORICAL_DETECTOR_PROFILES);
  assert.equal(new Set(report.profiles.map(x=>x.profile)).size,12);
  assert.ok(report.profiles.every(x=>x.required_history&&x.required_history.base&&x.required_history.frames));
  const professor=report.profiles.find(x=>x.profile==='PROFESSOR_RADAR');
  assert.equal(professor.mode,'EXTERNAL_FEED_ARCHIVE_REQUIRED');
  assert.ok(professor.external_evidence_required.includes('PROFESSOR_NEWS_ARCHIVE'));
  assert.equal(report.policy.network_access,false);
});

test('replay refuses to score Professor without historical news and stream archives',()=>{
  const requirements=historicalProfileRequirements('PROFESSOR_RADAR');
  const baseRows=Array.from({length:120},()=>({}));
  const fiveRows=Array.from({length:60},()=>({}));
  const failures=assessHistoricalProfileCoverage('PROFESSOR_RADAR',{
    oneMinute:baseRows,fiveMinute:fiveRows,timeframes:{},dataPolicy:{tradeCoverageComplete:true}
  },{});
  assert.ok(failures.includes('HISTORICAL_EXTERNAL_EVIDENCE_UNAVAILABLE:PROFESSOR_NEWS_ARCHIVE'));
  assert.ok(failures.includes('HISTORICAL_EXTERNAL_EVIDENCE_UNAVAILABLE:PROFESSOR_STREAM_TRANSCRIPT_ARCHIVE'));
  assert.deepEqual(requirements.frames,{});
});

test('Whale replay requires complete aggregate-trade coverage and never assumes book history exists',()=>{
  const requirements=historicalProfileRequirements('WHALE_ACCUMULATION_RADAR');
  const baseRows=Array.from({length:120},()=>({}));
  const fiveRows=Array.from({length:60},()=>({}));
  const base={oneMinute:baseRows,fiveMinute:fiveRows,timeframes:{},dataPolicy:{tradeCoverageComplete:false}};
  const failures=assessHistoricalProfileCoverage('WHALE_ACCUMULATION_RADAR',base,{});
  assert.ok(failures.includes('HISTORICAL_AGG_TRADE_COVERAGE_INCOMPLETE'));
  assert.ok(requirements.unavailableEvidence.includes('HISTORICAL_ORDERBOOK_UNAVAILABLE'));
  const complete=assessHistoricalProfileCoverage('WHALE_ACCUMULATION_RADAR',{
    ...base,dataPolicy:{tradeCoverageComplete:true}
  },{});
  assert.ok(!complete.includes('HISTORICAL_AGG_TRADE_COVERAGE_INCOMPLETE'));
});

test('historical report attachment includes measured early/missed move outcome analysis',()=>{
  const replay={
    symbol:'TESTUSDT',
    data_quality:{
      candle_fetch_complete:true,replay_mode:'CANDLE_ONLY_FALLBACK',
      trade_coverage_complete:false,synthetic_data_used:false
    },
    summary:{replay_steps:0,accepted:0,rejected:0},
    steps:[]
  };
  const attached=attachHistoricalMoveOutcomeAnalysis(replay);
  assert.equal(attached.evaluation.version,'RADARX_MOVE_OUTCOME_ANALYSIS_V1');
  assert.equal(attached.evaluation.symbol,'TESTUSDT');
  assert.equal(attached.evaluation.candidate_detection.mode,'CANDIDATE_SHADOW_NOT_NOTIFICATION');
  assert.equal(attached.evaluation.observation.accepted,0);
  assert.equal(attached.evaluation.observation.trade_coverage_complete,false);
});

test('historical replay CLI profile dry-run performs no network access and identifies candle-only shadow limitations',()=>{
  const script=resolve(dirname(fileURLToPath(import.meta.url)),'../tools/historical-replay.mjs');
  const run=spawnSync(process.execPath,[script,'--dry-run','--detector-profile','RADAR8_PREMOVE_SHADOW','--symbols','GTCUSDT','--max-trades','2000000'],{encoding:'utf8',timeout:10_000});
  assert.equal(run.status,0,run.stderr||run.stdout);
  const report=JSON.parse(run.stdout);
  assert.equal(report.status,'DRY_RUN_NO_NETWORK');
  assert.equal(report.detector.profile,'RADAR8_PREMOVE_SHADOW');
  assert.equal(report.detector.mode,'PRE_MOVE_CANDLE_ONLY_SHADOW');
  assert.equal(report.detector.historical_book_required,true);
  assert.equal(report.detector.required_history.frames['4h'],220);
  assert.equal(report.detector.required_history.frames['BTCUSDT:5m'],60);
  assert.equal(report.limits.max_trades,2_000_000);
  assert.equal(report.policy.real_order_execution,false);
});

test('historical candidate shadow never counts as an alert acceptance',()=>{
  const result=buildCandidateShadowResult('RADAR8_PREMOVE_SHADOW',{
    eligible:true,stage:'PRE_EXPANSION',data_quality:92,closed_candles_only:true,
    reason_codes:['BUY_FLOW_TRANSITION_CONFIRMED'],risk_flags:[]
  },{symbol:'TESTUSDT',now:1_700_000_000_000,ticker:{quoteVolume24h:9000000,priceChange24h:1.4}},{
    eligible:true,score:84,stage:'PRE_EXPANSION',
    reasonCodes:['BUY_FLOW_TRANSITION_CONFIRMED'],
    extraGateFailures:['HISTORICAL_ORDERBOOK_UNAVAILABLE','LIVE_PUSH_GATE_NOT_SIMULATED']
  });
  assert.equal(result.accepted,false);
  assert.equal(result.candidate_detected,true);
  assert.equal(result.candidate_eligible,true);
  assert.equal(result.candidate_mode,'RADAR8_PREMOVE_SHADOW_CANDIDATE_SHADOW');
  assert.ok(result.candidate_reasons.includes('HISTORICAL_CANDIDATE_DETECTED'));
  assert.ok(result.notification_gate.failures.includes('HISTORICAL_ORDERBOOK_UNAVAILABLE'));
  assert.equal(result.shadow_evaluation.live_notification_simulated,false);
});

test('historical detector profiles fail closed when required closed timeframe coverage is missing',()=>{
  const profile='RADAR8_PREMOVE_SHADOW';
  const requirements=historicalProfileRequirements(profile,{
    earlyExpansionRadar:{fifteenMinuteKlines:160,oneHourKlines:260,fourHourKlines:220}
  });
  assert.deepEqual(requirements.frames,{'15m':160,'1h':260,'4h':220,'BTCUSDT:5m':60});
  const coverage=Object.fromEntries(Object.entries(requirements.frames).map(([key,bars])=>[
    key,{complete:true,rows:bars,interval:key.includes(':')?'5m':key}
  ]));
  const input={
    oneMinute:Array.from({length:50},()=>({closed:true})),
    fiveMinute:Array.from({length:12},()=>({closed:true})),
    timeframes:Object.fromEntries(Object.entries(requirements.frames).map(([key,bars])=>[
      key,Array.from({length:bars},()=>({closed:true}))
    ]))
  };
  assert.deepEqual(assessHistoricalProfileCoverage(profile,input,coverage,{
    earlyExpansionRadar:{fifteenMinuteKlines:160,oneHourKlines:260,fourHourKlines:220}
  }),[]);
  const missing={...coverage,'4h':{...coverage['4h'],complete:false}};
  const blocked=assessHistoricalProfileCoverage(profile,input,missing,{
    earlyExpansionRadar:{fifteenMinuteKlines:160,oneHourKlines:260,fourHourKlines:220}
  });
  assert.ok(blocked.includes('HISTORICAL_TIMEFRAME_COVERAGE_INCOMPLETE:4h'));
  const thinInput={...input,timeframes:{...input.timeframes,'BTCUSDT:5m':input.timeframes['BTCUSDT:5m'].slice(1)}};
  const thin=assessHistoricalProfileCoverage(profile,thinInput,coverage,{
    earlyExpansionRadar:{fifteenMinuteKlines:160,oneHourKlines:260,fourHourKlines:220}
  });
  assert.ok(thin.includes('HISTORICAL_TIMEFRAME_ROWS_BELOW_MINIMUM:BTCUSDT:5m'));
});

test('historical public-data replay retries a bounded 429 cooldown without synthesizing data', async () => {
  let calls=0;
  const waits=[];
  const retryLog=[];
  const value=await withHistoricalRateLimitRetry(async()=>{
    calls++;
    if(calls<3){
      const error=new Error('BINANCE_RATE_LIMIT');
      error.name='RestRateLimitError';
      error.retryMs=1250;
      throw error;
    }
    return {source:'BINANCE_PUBLIC_REST',data:[1,2,3]};
  },{
    label:'test-kline',
    maxAttempts:4,
    maxWaitMs:5000,
    sleepFn:async ms=>waits.push(ms),
    onRetry:row=>retryLog.push(row)
  });
  assert.equal(calls,3);
  assert.deepEqual(waits,[1250,1250]);
  assert.equal(retryLog.length,2);
  assert.deepEqual(value.data,[1,2,3]);
});

test('historical replay stops rather than retrying unbounded rate-limit waits', async () => {
  let calls=0;
  const waits=[];
  await assert.rejects(withHistoricalRateLimitRetry(async()=>{
    calls++;
    const error=new Error('BINANCE_RATE_LIMIT');
    error.name='RestRateLimitError';
    error.retryMs=120001;
    throw error;
  },{
    maxAttempts:5,maxWaitMs:120000,
    sleepFn:async ms=>waits.push(ms),
    onRetry:()=>{}
  }),/HISTORICAL_RETRY_WAIT_EXCEEDS_LIMIT/);
  assert.equal(calls,1);
  assert.deepEqual(waits,[]);
});

function candles(count = 300) {
  const rows = [];
  let price = 1;
  for (let i = 0; i < count; i++) {
    const openTime = ORIGIN + i * MINUTE;
    const open = price;
    const move = i > count - 8 ? 0.12 : 0.0004;
    const close = open * (1 + move);
    rows.push({
      openTime, closeTime: openTime + MINUTE - 1,
      open, high: Math.max(open, close) * 1.002, low: Math.min(open, close) * 0.998,
      close, volume: 100 + i, quoteVolume: (100 + i) * close, tradeCount: 10 + i,
      takerBuyBaseVolume: (100 + i) * 0.6,
      takerBuyQuoteVolume: (100 + i) * close * 0.6, closed: true
    });
    price = close;
  }
  return rows;
}
function syntheticTrades(rows) {
  const out = [];
  let id = 1;
  for (const c of rows) {
    for (let i = 0; i < 3; i++) out.push({
      a: id++, T: c.openTime + 5_000 + i * 10_000, p: String(c.close), q: '10', m: i === 0
    });
  }
  return out;
}

test('historical 24h ticker values require 1,440 contiguous closed minutes and keep gaps unknown',()=>{
  const nowClose=Math.floor(Date.now()/MINUTE)*MINUTE-1;
  const count=24*60+6;
  const lastOpen=nowClose-MINUTE+1;
  const firstOpen=lastOpen-(count-1)*MINUTE;
  const rows=[];
  let price=1;
  for(let i=0;i<count;i++){
    const openTime=firstOpen+i*MINUTE;
    const open=price,close=open*(1.0001);
    rows.push({
      openTime,closeTime:openTime+MINUTE-1,open,high:close*1.001,low:open*.999,close,
      volume:10,quoteVolume:1000,tradeCount:20,closed:true
    });
    price=close;
  }
  const start=rows.at(-1).openTime;
  const end=rows.at(-1).closeTime;
  const evaluateTicker=series=>{
    const observed=[];
    runHistoricalReplay({
      symbol:'COVERAGEUSDT',oneMinuteCandles:series,startTime:start,endTime:end,
      tradeCoverageComplete:false,allowCandleOnlyFallback:true,outcomeHorizonMs:0,
      evaluate(input){observed.push(input.ticker);return {accepted:false,reason_codes:['TICKER_24H_COVERAGE_TEST']};}
    });
    return observed[0];
  };
  const complete=evaluateTicker(rows);
  assert.equal(complete.ticker_24h_coverage_complete,true);
  assert.equal(complete.ticker_24h_candle_count,1440);
  assert.equal(complete.ticker_24h_expected_candle_count,1440);
  assert.equal(complete.quoteVolume24h,1_440_000);
  assert.equal(complete.tradeCount24h,28_800);
  assert.ok(Number.isFinite(complete.priceChange24h));

  const gapAt=rows[24*60-10].openTime;
  const gapped=evaluateTicker(rows.filter(row=>row.openTime!==gapAt));
  assert.equal(gapped.ticker_24h_coverage_complete,false);
  assert.equal(gapped.priceChange24h,null);
  assert.equal(gapped.quoteVolume24h,null);
  assert.equal(gapped.tradeCount24h,null);
});

test('five-minute aggregate requires five contiguous closed one-minute candles', () => {
  const rows = candles(10);
  assert.equal(aggregateFiveMinuteCandles(rows).length, 2);
  assert.equal(aggregateFiveMinuteCandles(rows.filter((_, i) => i !== 2)).length, 1);
  assert.equal(normalizeHistoricalCandles([...rows, {...rows[1], close: 0}]).length, rows.length);
});

test('replay never passes future candles or unfinished 3-second trade windows to evaluator', () => {
  const rows = candles(300);
  const trades = syntheticTrades(rows);
  const start = rows[190].openTime;
  const end = rows[280].closeTime;
  const replay = runHistoricalReplay({
    symbol: 'GTCUSDT', oneMinuteCandles: rows, aggTrades: trades,
    startTime: start, endTime: end, tradeCoverageComplete: true,
    evaluate(input) {
      assert.ok(input.oneMinute.length > 0);
      assert.ok(input.oneMinute.every(c => c.closed === true && c.closeTime <= input.now));
      assert.ok(input.fiveMinute.every(c => c.closed === true && c.closeTime <= input.now));
      assert.ok(input.aggTrades.every(t => t.T < Math.floor(input.now / 3000) * 3000));
      assert.ok(Math.max(...input.oneMinute.map(c => c.closeTime)) <= input.now);
      assert.ok(Math.max(...input.fiveMinute.map(c => c.closeTime), 0) <= input.now);
      return {accepted: false, reason_codes: ['TEST_REJECT'], stage: 'WATCH', score: 50};
    }
  });
  assert.ok(replay.steps.length > 80);
  assert.ok(replay.steps.every(x => x.decision === 'REJECTED'));
  assert.ok(replay.steps.every(x => x.reason_codes.includes('TEST_REJECT')));
  assert.ok(replay.steps.every(x => x.input_max_candle_close_at <= x.timestamp));
  assert.equal(replay.steps[0].outcome.is_future_data_for_scoring, false);
  assert.equal(replay.data_quality.candle_fetch_complete,true);
  assert.equal(replay.data_quality.window_candles_expected,replay.data_quality.window_candles_observed);
  assert.equal(replay.evaluation.version,'RADARX_MOVE_OUTCOME_ANALYSIS_V1');
  assert.equal(replay.evaluation.observation.candle_coverage_complete,true);
  assert.equal(replay.evaluation.policy.real_order_execution,false);
});

test('replay applies alert cooldown deterministically per symbol', () => {
  const rows = candles(260);
  const start = rows[180].openTime;
  const replay = runHistoricalReplay({
    symbol: 'WUSDT', oneMinuteCandles: rows, aggTrades: syntheticTrades(rows), startTime: start,
    endTime: rows[190].closeTime, tradeCoverageComplete:true, alertCooldownMs: 2 * MINUTE,
    evaluate() { return {accepted: true, stage: 'PRE_EXPANSION', score: 90}; }
  });
  assert.equal(replay.steps[0].decision, 'ACCEPTED');
  assert.equal(replay.steps[1].decision, 'REJECTED');
  assert.ok(replay.steps[1].reason_codes.includes('SYMBOL_ALERT_COOLDOWN'));
  assert.equal(replay.steps[2].decision, 'ACCEPTED');
});

test('historical candidate telemetry counts one continuous setup as one episode', () => {
  const rows = candles(260);
  const replay = runHistoricalReplay({
    symbol: 'WUSDT',
    oneMinuteCandles: rows,
    aggTrades: syntheticTrades(rows),
    startTime: rows[180].openTime,
    endTime: rows[186].closeTime,
    tradeCoverageComplete: true,
    candidateCooldownMs: 3 * MINUTE,
    candidateResetMs: 2 * MINUTE,
    evaluate() {
      return {
        accepted: false,
        candidate_detected: true,
        candidate_mode: 'TEST_CANDIDATE_SHADOW',
        candidate_reasons: ['CANDIDATE_TEST'],
        reason_codes: ['STRICT_GATE_BLOCKED']
      };
    }
  });
  assert.equal(replay.steps.length, 7);
  assert.equal(replay.summary.accepted, 0, 'candidate shadow must never become an accepted alert');
  assert.equal(replay.summary.candidate_raw_detections, 7);
  assert.equal(replay.summary.candidate_detections, 1);
  assert.equal(replay.summary.candidate_shadow_detections, 1);
  assert.equal(replay.summary.candidate_suppressed_by_cooldown, 0,
    'continuous true observations are duplicates within the active episode, not cooldown-rejected new episodes');
  assert.equal(replay.summary.candidate_duplicate_observations, 6);
  const duplicates = replay.steps.filter(row => row.candidate_duplicate_observation);
  assert.equal(duplicates.length, 6);
  assert.ok(duplicates.every(row => row.candidate_detected === false &&
    row.candidate_raw_detected === true &&
    row.candidate_reasons.includes('CANDIDATE_EPISODE_ALREADY_ACTIVE')));
  assert.deepEqual(replay.steps.filter(row => row.candidate_detected).map(row => row.timestamp), [
    replay.steps[0].timestamp
  ]);
});

test('a candidate episode resets only after a sustained absence and respects episode cooldown', () => {
  const rows = candles(280);
  const flags = [
    true, true, true, false, false, false, true, true, true, false, false, false, true
  ];
  let i = 0;
  const replay = runHistoricalReplay({
    symbol: 'EPISODEUSDT',
    oneMinuteCandles: rows,
    aggTrades: syntheticTrades(rows),
    startTime: rows[180].openTime,
    endTime: rows[192].closeTime,
    tradeCoverageComplete: true,
    candidateCooldownMs: 8 * MINUTE,
    candidateResetMs: 2 * MINUTE,
    evaluate() {
      const candidate_detected = flags[i++] === true;
      return {accepted:false,candidate_detected,reason_codes:['TEST_EPISODE_RESET']};
    }
  });
  assert.equal(replay.summary.candidate_raw_detections,7);
  assert.equal(replay.summary.candidate_detections,2);
  assert.equal(replay.summary.candidate_duplicate_observations,4);
  assert.equal(replay.summary.candidate_suppressed_by_cooldown,1);
  assert.deepEqual(replay.steps.filter(row => row.candidate_detected).map(row=>row.timestamp),[
    replay.steps[0].timestamp,replay.steps[12].timestamp
  ]);
});

test('incomplete aggregate-trade coverage fails closed without scoring', () => {
  const rows = candles(250);
  let called = false;
  const replay = runHistoricalReplay({
    symbol: 'GTCUSDT', oneMinuteCandles: rows, startTime: rows[180].openTime,
    endTime: rows[184].closeTime, tradeCoverageComplete: false,
    evaluate() { called = true; return {accepted: true}; }
  });
  assert.equal(called, false);
  assert.equal(replay.summary.premove_50_status, 'TRADE_COVERAGE_INCOMPLETE');
  assert.equal(replay.summary.first_actual_window_50pct_at, null);
  assert.equal(replay.data_quality.replay_mode,'BLOCKED_INCOMPLETE');
  assert.equal(replay.evaluation.observation.candle_coverage_complete,false);
  assert.equal(replay.evaluation.moderate_move.classification,'INCOMPLETE_MARKET_DATA');
  assert.ok(replay.steps.length > 0);
  assert.ok(replay.steps.every(x => x.decision === 'REJECTED' &&
    x.reason_codes.includes('AGG_TRADES_HISTORY_INCOMPLETE')));
});

test('forward +50/+70 percent labels are outcomes, separate from evaluator input', () => {
  const rows = candles(300);
  let sawOutcomeOnlyLeak = false;
  const start = rows[190].openTime;
  const trades = syntheticTrades(rows);
  const replay = runHistoricalReplay({
    symbol: 'WUSDT', oneMinuteCandles: rows, aggTrades: trades, startTime: start,
    endTime: rows[299].closeTime, tradeCoverageComplete: true,
    evaluate(input) {
      if ('outcome' in input || 'forward_max_upside_pct' in input) sawOutcomeOnlyLeak = true;
      return {accepted: false, stage: 'WATCH'};
    }
  });
  assert.equal(sawOutcomeOnlyLeak, false);
  assert.ok(replay.steps.every(x => 'outcome' in x && x.outcome.is_future_data_for_scoring === false));
  assert.notEqual(replay.summary.first_actual_window_50pct_at, null);
  const baseline = rows.find(x=>x.openTime>=start&&x.closeTime<=rows[299].closeTime).open;
  const expectedCross = trades.find(x=>x.T>=start&&x.T<=rows[299].closeTime&&Number(x.p)>=baseline*1.5).T;
  assert.equal(replay.summary.first_actual_window_50pct_at, expectedCross,
    'target crossing must use the first public aggregate-trade timestamp at or above the threshold');
  assert.equal(replay.summary.actual_window_50pct_timestamp_source, 'BINANCE_PUBLIC_AGG_TRADES');
  assert.equal(replay.summary.actual_window_50pct_alignment, 'BINANCE_AGGTRADE_TIMESTAMP');
  assert.ok(replay.summary.first_actual_window_50pct_at < replay.summary.first_actual_window_50pct_candle_close_at,
    'trade crossing time should be more precise than minute candle close time');
  assert.equal(replay.summary.first_accepted_at, null);
  assert.equal(replay.summary.premove_50_status, 'NO_CORE_TRIGGER_BEFORE_PLUS_50_PERCENT');
});


test('replay reports dynamic early warnings separately from strict acceptances',()=>{
  const rows=candles(260);
  const replay=runHistoricalReplay({
    symbol:'WUSDT',oneMinuteCandles:rows,aggTrades:syntheticTrades(rows),
    startTime:rows[180].openTime,endTime:rows[184].closeTime,tradeCoverageComplete:true,alertCooldownMs:0,
    evaluate(input){
      return {
        accepted:true,accepted_mode:'DYNAMIC_EARLY_WARNING',
        early_warning:{eligible:true,score:80,soft_failures:['RISK:ADVANCED_CHASE_RISK']},
        score:86,stage:'PRE_EXPANSION_WATCH',reason_codes:[],
        alert:{eligible:true,notification_mode:'DYNAMIC_EARLY_WARNING',early_warning:{eligible:true,score:80}}
      };
    }
  });
  assert.equal(replay.summary.accepted,5);
  assert.equal(replay.summary.first_early_warning_accepted_at,replay.steps[0].timestamp);
  assert.equal(replay.summary.first_strict_accepted_at,null);
  assert.deepEqual(replay.summary.accepted_mode_counts,[{mode:'DYNAMIC_EARLY_WARNING',count:5}]);
  assert.equal(replay.steps[0].accepted_mode,'DYNAMIC_EARLY_WARNING');
  assert.equal(replay.steps[0].early_warning_score,80);
});

test('replay preserves core, elite and notification rejection stages for forensic review', () => {
  const rows = candles(260);
  const replay = runHistoricalReplay({
    symbol: 'GTCUSDT', oneMinuteCandles: rows, aggTrades:syntheticTrades(rows), tradeCoverageComplete:true,
    startTime: rows[180].openTime, endTime: rows[184].closeTime,
    evaluate(input) {
      return {
        accepted: false,
        score: 87.1,
        stage: 'BUILDING',
        reason_codes: ['BASE_ALERT_NOT_ELIGIBLE'],
        alert: {
          eligible: false,
          risk_flags: ['LOW_CONFLUENCE'],
          strong_move: {
            eligible: false, stage: 'BUILDING', score: 87.1,
            reasons: ['liquidity rising', 'price trigger incomplete'],
            metrics: {
              return_1m: 0.18, return_3m: 0.61, acceleration: 0.21,
              volume_ratio: 1.8, trade_ratio: 1.4,
              taker_buy_ratio: 0.68, three_second_taker_buy_ratio: 0.72,
              taker_buy_pressure_confirmed: false, independent_confirmations: 3,
              flash_score: 87.1, flash_confirmations: 3,
              liquidity_acceleration: {three_minute_acceleration: 0.3, score: 79},
              breakout_up: true
            }
          },
          elite_gate: {
            eligible: false, score: 83.2, confirmations: 3, category_hits: 4,
            risk_flags: ['LOW_CONFLUENCE', 'LOW_CATEGORY_DIVERSITY']
          },
          notification_gate: {eligible: false, failures: ['BASE_ALERT_NOT_ELIGIBLE']}
        }
      };
    }
  });
  const row = replay.steps[0];
  assert.equal(row.decision, 'REJECTED');
  assert.equal(row.rejection_group, 'STRONG_MOVE_CORE_GATE');
  assert.equal(row.candidate_eligible, false);
  assert.equal(row.core_trigger_eligible, false);
  assert.equal(row.signal_metrics.taker_buy_ratio_1m_3m, 0.68);
  assert.equal(row.signal_metrics.taker_buy_ratio_3s, 0.72);
  assert.equal(row.signal_metrics.liquidity_acceleration_3m, 0.3);
  assert.ok(row.core_reasons.includes('price trigger incomplete'));
  assert.ok(row.elite_gate.risk_flags.includes('LOW_CATEGORY_DIVERSITY'));
  assert.ok(replay.summary.rejection_groups.some(x => x.group === 'STRONG_MOVE_CORE_GATE'));
});


test('historical trade fetch uses the production generic REST client and carries symbol across fromId pages',async()=>{
  const calls=[];
  const firstPage=Array.from({length:1000},(_,i)=>({a:10+i,T:10_000+i*10,p:'1.25',q:'2',m:i%2===0}));
  const lastPage=[{a:1010,T:50_000,p:'1.5',q:'3',m:false}];
  const client={async request(path,query){
    calls.push({path,query});
    return {data:calls.length===1?firstPage:lastPage,source:'TEST_FIXTURE',receivedAt:Date.now()};
  }};
  const result=await fetchAggregateTrades(client,'GTCUSDT',10_000,50_000,{maxPages:3,maxTrades:2000});
  assert.equal(result.complete,true);
  assert.equal(result.coverage.pages,2);
  assert.equal(result.trades.length,1001);
  assert.deepEqual(calls.map(x=>x.path),['/api/v3/aggTrades','/api/v3/aggTrades']);
  assert.ok(calls.every(x=>x.query.symbol==='GTCUSDT'));
  assert.equal(calls[0].query.startTime,10_000);
  assert.equal(calls[0].query.endTime,50_000);
  assert.equal(calls[1].query.fromId,1010);
  assert.equal(result.trades.at(-1).T,50_000);
});

test('empty REST aggTrade page never proves full historical coverage', async () => {
  let calls = 0;
  const client = {async request(path, query) {
    calls++;
    assert.equal(path, '/api/v3/aggTrades');
    assert.equal(query.symbol, 'BTCUSDT');
    return {data: [], source: 'TEST_FIXTURE', receivedAt: Date.now()};
  }};
  const result = await fetchAggregateTrades(client, 'BTCUSDT', 10_000, 50_000, {
    maxPages: 3, maxTrades: 2_000
  });
  assert.equal(calls, 1);
  assert.equal(result.complete, false);
  assert.equal(result.trades.length, 0);
  assert.equal(result.coverage.rows, 0);
  assert.equal(result.coverage.last_trade_time, null);
  assert.equal(result.coverage.terminal_response_empty, true);
  assert.equal(result.coverage.termination_reason, 'EMPTY_AGGTRADE_PAGE_BEFORE_VERIFIED_END');
});

test('empty second aggTrade page after a full page remains incomplete before the requested end', async () => {
  const calls = [];
  const firstPage = Array.from({length: 1_000}, (_, i) => ({
    a: 10 + i, T: 10_000 + i * 10, p: '1.25', q: '2', m: i % 2 === 0
  }));
  const client = {async request(path, query) {
    calls.push({path, query});
    return {data: calls.length === 1 ? firstPage : [], source: 'TEST_FIXTURE', receivedAt: Date.now()};
  }};
  const result = await fetchAggregateTrades(client, 'BTCUSDT', 10_000, 50_000, {
    maxPages: 3, maxTrades: 2_000
  });
  assert.equal(result.complete, false);
  assert.equal(result.trades.length, 1_000);
  assert.equal(result.coverage.rows, 1_000);
  assert.equal(result.coverage.terminal_response_empty, true);
  assert.equal(result.coverage.last_trade_time, 19_990);
  assert.equal(calls[1].query.fromId, 1_010);
});

test('zero-row archived aggTrade window is accepted only when checksum and closed-Kline trade counts agree', () => {
  const archivedEmpty = {
    trades: [], complete: true,
    coverage: {
      source: 'BINANCE_DATA_VISION_SPOT_AGGTRADES', complete: true,
      checksum_verified: true, archives_verified: 1, rows: 0
    }
  };
  const contradicted = validateEmptyHistoricalTradeCoverage(archivedEmpty, {
    candles: [{openTime: 10_000, closeTime: 69_999, tradeCount: 12}],
    startTime: 10_000, endTime: 69_999
  });
  assert.equal(contradicted.complete, false);
  assert.equal(contradicted.coverage.reason, 'EMPTY_AGGTRADES_CONTRADICT_KLINE_TRADE_ACTIVITY');
  assert.equal(contradicted.coverage.kline_reported_trade_count, 12);

  const verifiedZero = validateEmptyHistoricalTradeCoverage(archivedEmpty, {
    candles: [{openTime: 10_000, closeTime: 69_999, tradeCount: 0}],
    startTime: 10_000, endTime: 69_999
  });
  assert.equal(verifiedZero.complete, true);
  assert.equal(verifiedZero.coverage.empty_window_verified, true);
  assert.equal(verifiedZero.coverage.empty_window_verification_source,
    'CHECKSUM_VERIFIED_ARCHIVE_AND_ZERO_KLINE_TRADE_COUNTS');

  const unverified = validateEmptyHistoricalTradeCoverage({
    ...archivedEmpty, coverage: {...archivedEmpty.coverage, checksum_verified: false}
  }, {
    candles: [{openTime: 10_000, closeTime: 69_999, tradeCount: 0}],
    startTime: 10_000, endTime: 69_999
  });
  assert.equal(unverified.complete, false);
  assert.equal(unverified.coverage.reason,
    'EMPTY_AGGTRADES_NOT_AUTHENTICATED_BY_CHECKSUM_VERIFIED_ARCHIVE');
});

test('opt-in candle-only fallback replays verified candles without inventing aggTrades', () => {
  const rows = candles(250);
  let called = false;
  const replay = runHistoricalReplay({
    symbol: 'GTCUSDT', oneMinuteCandles: rows, aggTrades: [{a:1,T:rows[180].openTime+1000,p:'1',q:'10',m:false}],
    startTime: rows[180].openTime, endTime: rows[184].closeTime,
    tradeCoverageComplete: false, allowCandleOnlyFallback: true,
    evaluate(input) {
      called = true;
      assert.equal(input.aggTrades.length, 0, 'partial public trades must be discarded rather than biasing flow metrics');
      assert.equal(input.dataPolicy.replayMode, 'CANDLE_ONLY_FALLBACK');
      assert.equal(input.dataPolicy.tradeCoverageComplete, false);
      assert.ok(input.oneMinute.every(c => c.closed === true && c.closeTime <= input.now));
      return {accepted:false, reason_codes:['NO_AGGTRADE_FLOW_CONFIRMATION']};
    }
  });
  assert.equal(called, true);
  assert.equal(replay.data_quality.replay_mode, 'CANDLE_ONLY_FALLBACK');
  assert.equal(replay.data_quality.candle_only_fallback_used, true);
  assert.equal(replay.data_quality.synthetic_data_used, false);
  assert.equal(replay.data_quality.trade_coverage_complete, false);
  assert.equal(replay.summary.first_actual_window_50pct_at, null,
    'exact event time must remain unknown without complete aggregate trades');
  assert.ok(replay.steps.every(x => x.decision === 'REJECTED'));
});

test('future closed candles score 5%/15% labels and drawdown only after the decision, never in evaluator input',()=>{
  const rows=candles(300);
  const start=rows[292].openTime,end=rows[292].closeTime,observationEnd=rows[299].closeTime;
  let calls=0;
  const replay=runHistoricalReplay({
    symbol:'WUSDT',oneMinuteCandles:rows,aggTrades:syntheticTrades(rows),
    startTime:start,endTime:end,outcomeEndTime:observationEnd,outcomeHorizonMs:7*MINUTE,
    tradeCoverageComplete:true,alertCooldownMs:0,
    evaluate(input){
      calls++;
      assert.ok(input.oneMinute.every(c=>c.closed===true&&c.closeTime<=input.now));
      assert.ok(input.fiveMinute.every(c=>c.closed===true&&c.closeTime<=input.now));
      assert.ok(input.aggTrades.every(t=>t.T<Math.floor(input.now/3000)*3000));
      assert.ok(input.oneMinute.every(c=>c.openTime<=rows[292].openTime));
      assert.equal('outcome' in input,false);
      return {accepted:false,stage:'WATCH',score:50,reason_codes:['NO_SIGNAL']};
    }
  });
  assert.equal(calls,1);
  const step=replay.steps[0];
  assert.equal(step.outcome.horizon_observed,true);
  assert.notEqual(step.outcome.first_future_hit_5pct_at,null);
  assert.notEqual(step.outcome.first_future_hit_15pct_at,null);
  assert.ok(step.outcome.forward_max_drawdown_pct_from_decision<=0);
  assert.ok(step.outcome.forward_return_pct_at_horizon>0);
  assert.equal(step.outcome.is_future_data_for_scoring,false);
  assert.ok(replay.data_quality.outcome_future_candles_loaded>0);
  assert.ok(step.input_max_candle_close_at<=step.timestamp);
});

test('incomplete future candle horizon stays unavailable instead of fabricating a no-move label',()=>{
  const rows=candles(300).filter((_,i)=>i!==295);
  const replay=runHistoricalReplay({
    symbol:'WUSDT',oneMinuteCandles:rows,startTime:rows.find(x=>x.openTime===ORIGIN+292*MINUTE).openTime,
    endTime:rows.find(x=>x.openTime===ORIGIN+292*MINUTE).closeTime,
    outcomeEndTime:ORIGIN+299*MINUTE+MINUTE-1,outcomeHorizonMs:7*MINUTE,
    tradeCoverageComplete:false,allowCandleOnlyFallback:true,
    evaluate(){return {accepted:false,reason_codes:['CANDLE_ONLY_TEST']};}
  });
  assert.equal(replay.steps.length,1);
  assert.equal(replay.steps[0].outcome.horizon_observed,false);
  assert.equal(replay.steps[0].outcome.forward_return_pct_at_horizon,null);
});

test('exact +5/+15 event timestamps remain unavailable when aggregate-trade coverage is incomplete',()=>{
  const rows=candles(250);
  const first={...rows[180],high:rows[180].open*1.06,close:rows[180].open*1.02};
  const fixed=rows.map(x=>x.openTime===rows[180].openTime?first:x);
  const replay=runHistoricalReplay({
    symbol:'GTCUSDT',oneMinuteCandles:fixed,startTime:first.openTime,endTime:first.closeTime,
    tradeCoverageComplete:false,allowCandleOnlyFallback:true,
    evaluate(){return {accepted:false,reason_codes:['NO_TRADE_COVERAGE']};}
  });
  assert.equal(replay.summary.first_actual_window_5pct_at,null);
  assert.equal(replay.summary.first_actual_window_5pct_candle_close_at,first.closeTime);
  assert.equal(replay.steps[0].outcome.actual_window_5pct_timestamp_source,'UNAVAILABLE_INCOMPLETE_TRADE_COVERAGE');
});

