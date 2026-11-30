import test from 'node:test';
import assert from 'node:assert/strict';
import {buildPreEventMovingAverageAudit} from '../core/pre-event-moving-average-audit.mjs';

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

test('invalid event anchor or empty lead set fails closed',()=>{
  assert.throws(()=>buildPreEventMovingAverageAudit({eventAt:null}),/PRE_EVENT_MA_EVENT_TIME_REQUIRED/);
  assert.throws(()=>buildPreEventMovingAverageAudit({eventAt:500*HOUR,leadMinutes:[]}),/PRE_EVENT_MA_LEAD_TIMES_REQUIRED/);
});
