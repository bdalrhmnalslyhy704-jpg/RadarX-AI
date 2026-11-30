import test from 'node:test';
import assert from 'node:assert/strict';
import {buildPreEventMovingAverageAudit,buildPreEventMovingAveragePatternAudit} from '../core/pre-event-moving-average-audit.mjs';

const HOUR=60*60*1000;
const FIVE=5*60*1000;

function makeRows({count,intervalMs,start=0,base=1,step=0.001}={}){
  return Array.from({length:count},(_,index)=>{
    const openTime=start+index*intervalMs;
    const open=base+index*step;
    const close=open+step*0.8;
    return {
      openTime,closeTime:openTime+intervalMs-1,
      open,high:close+step*0.2,low:open-step*0.1,close,
      closed:true
    };
  });
}

test('pre-event SMA audit exposes 7/25/99 states on 5m, 1h and 4h closed candles',()=>{
  const hourly=makeRows({count:500,intervalMs:HOUR,base:10,step:0.01});
  const five=makeRows({count:500*12,intervalMs:FIVE,base:10,step:0.0008});
  const eventAt=500*HOUR;
  const report=buildPreEventMovingAverageAudit({
    fiveMinuteCandles:five,hourlyCandles:hourly,eventAt,leadMinutes:[60,15]
  });
  assert.equal(report.schema_version,'RADARX_PRE_EVENT_SMA_AUDIT_V1');
  assert.equal(report.method,'SIMPLE_MOVING_AVERAGES_OF_CLOSED_CANDLES_ONLY');
  assert.deepEqual(report.lead_minutes,[60,15]);
  for(const snapshot of report.snapshots){
    for(const timeframe of ['5m','1h','4h']){
      const frame=snapshot.timeframes[timeframe];
      assert.equal(frame.no_future_data_used,true);
      assert.ok(Date.parse(frame.latest_close_at)<Date.parse(snapshot.cutoff_at));
      assert.equal(frame.periods.ma7.ready,true);
      assert.equal(frame.periods.ma25.ready,true);
      assert.equal(frame.periods.ma99.ready,true);
      assert.equal(frame.periods.ma7.price_above,true);
      assert.equal(frame.periods.ma25.price_above,true);
      assert.equal(frame.periods.ma99.price_above,true);
      assert.equal(frame.bullish_sma_7_25_99_stack,true);
    }
  }
  assert.equal(report.limits.live_detector_thresholds_changed,false);
  assert.equal(report.limits.no_future_candle_used,true);
});

test('direct 4h warmup candles can establish SMA99 without synthetic hourly aggregation',()=>{
  const FOUR_HOUR=4*HOUR;
  const eventAt=150*FOUR_HOUR;
  const five=makeRows({count:150*48,intervalMs:FIVE,base:10,step:0.0001});
  const hourly=makeRows({count:50,intervalMs:HOUR,base:10,step:0.001});
  const fourHour=makeRows({count:150,intervalMs:FOUR_HOUR,base:10,step:0.01});
  const report=buildPreEventMovingAverageAudit({
    fiveMinuteCandles:five,hourlyCandles:hourly,fourHourCandles:fourHour,
    eventAt,leadMinutes:[60]
  });
  const frames=report.snapshots[0].timeframes;
  assert.equal(frames['4h'].periods.ma99.ready,true);
  assert.equal(frames['1h'].periods.ma99.ready,false);
  assert.equal(frames['4h'].no_future_data_used,true);
});

test('future candles and gaps are excluded rather than filled for SMA readiness',()=>{
  const eventAt=500*HOUR;
  const hourly=makeRows({count:502,intervalMs:HOUR,base:5,step:0.01});
  const five=makeRows({count:502*12,intervalMs:FIVE,base:5,step:0.0008});
  const gappedHourly=hourly.filter(row=>row.openTime!==450*HOUR);
  const report=buildPreEventMovingAverageAudit({
    fiveMinuteCandles:five,hourlyCandles:gappedHourly,eventAt,leadMinutes:[60]
  });
  const snapshot=report.snapshots[0];
  assert.ok(Date.parse(snapshot.timeframes['1h'].latest_close_at)<eventAt-HOUR);
  assert.equal(snapshot.timeframes['1h'].periods.ma7.ready,true);
  assert.equal(snapshot.timeframes['1h'].periods.ma99.ready,false);
  assert.equal(snapshot.timeframes['4h'].periods.ma7.ready,true);
  assert.equal(snapshot.timeframes['4h'].periods.ma99.ready,false);
  assert.equal(snapshot.timeframes['5m'].periods.ma99.ready,true);
});


function patternCase(symbol,cohort,positive,pattern,complete=true){
  const frame=(ready,above7=false,above25=false,above99=false)=>({
    ready,
    periods:{
      ma7:{ready,price_above:above7},
      ma25:{ready,price_above:above25},
      ma99:{ready,price_above:above99}
    }
  });
  return {
    symbol,cohort,
    anchorMarker:positive?'FIRST_4PCT_RANGE_BREAK_WITH_8PCT_24H_FOLLOW_THROUGH':'FALLBACK_MAX_24H_RANGE_EXPANSION_NO_CONFIRMED_CONTINUATION',
    forensics:{
      outcomes:{complete_24h:complete},
      moving_average_audit:{snapshots:[{
        lead_minutes:60,timeframes:{
          '5m':frame(true,pattern,pattern,true),
          '1h':frame(true,true,true,!pattern),
          '4h':frame(true,true,true,!pattern)
        }
      }]}
    }
  };
}

test('multi-timeframe SMA reclaim pattern is compared to both positive and negative cases',()=>{
  const report=buildPreEventMovingAveragePatternAudit([
    patternCase('AAAUSDT','USER_SCREENSHOT_CANDIDATE',true,true),
    patternCase('BBBUSDT','USER_SCREENSHOT_CANDIDATE',true,true),
    patternCase('CCCUSDT','USER_SCREENSHOT_CANDIDATE',true,false),
    patternCase('DDDUSDT','CONTROL',false,true),
    patternCase('EEEUSDT','CONTROL',false,false),
    patternCase('FFFUSDT','CONTROL',false,true,false)
  ],{leadMinutes:[60]});
  const lead=report.leads['60'];
  assert.equal(report.sample_cases,5);
  assert.equal(lead.all_cases.true_positive_cases,2);
  assert.equal(lead.all_cases.false_positive_cases,1);
  assert.equal(lead.all_cases.false_negative_cases,1);
  assert.equal(lead.all_cases.true_negative_cases,1);
  assert.equal(lead.all_cases.positive_event_recall_pct,66.67);
  assert.equal(lead.all_cases.negative_case_specificity_pct,50);
  assert.equal(lead.all_cases.event_precision_pct,66.67);
  assert.equal(lead.by_cohort.CONTROL.cases,2);
  assert.equal(report.limitations.no_detector_gate_or_neural_training_label_changed,true);
});

test('invalid event anchor or empty lead set fails closed',()=>{
  assert.throws(()=>buildPreEventMovingAverageAudit({eventAt:null}),/PRE_EVENT_MA_EVENT_TIME_REQUIRED/);
  assert.throws(()=>buildPreEventMovingAverageAudit({eventAt:500*HOUR,leadMinutes:[]}),/PRE_EVENT_MA_LEAD_TIMES_REQUIRED/);
});
