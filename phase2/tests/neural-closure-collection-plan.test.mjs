import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createBinanceKlinePageWindows,
  selectSymbolDecisionTimes
} from '../core/neural-closure-collection-plan.mjs';

test('bounded kline page plan covers a complete 180-day 1m window without gaps or overlap',()=>{
  const intervalMs=60_000;
  const startTime=Date.UTC(2026,5,1);
  const candleCount=180*24*60;
  const endTime=startTime+(candleCount-1)*intervalMs;
  const pages=createBinanceKlinePageWindows({
    startTime,endTime,intervalMs,pageLimit:1000
  });
  assert.equal(pages.length,260);
  assert.equal(pages[0].expected_candles,1000);
  assert.equal(pages.at(-1).expected_candles,200);
  assert.equal(pages[0].start_time,startTime);
  assert.equal(pages.at(-1).end_time,endTime);
  for(let i=1;i<pages.length;i++){
    assert.equal(pages[i].start_time,pages[i-1].end_time+intervalMs);
    assert.equal(pages[i-1].expected_candles,1000);
  }
  assert.equal(pages.reduce((sum,page)=>sum+page.expected_candles,0),candleCount);
});

test('symbol-day sampling selects exactly two separated 4h slots each UTC day and is deterministic',()=>{
  const intervalMs=4*60*60_000;
  const start=Date.UTC(2026,0,1)+15*60_000-1;
  const all=Array.from({length:30*6},(_,index)=>start+index*intervalMs);
  const first=selectSymbolDecisionTimes(all,'BTCUSDT',2);
  const again=selectSymbolDecisionTimes(all,'BTCUSDT',2);
  assert.deepEqual(first,again);
  assert.equal(first.decision_times.length,60);
  assert.equal(first.selected_slots_utc_4h.length,2);
  assert.equal(first.temporal_stride_hours,12);
  const byDay=new Map();
  for(const at of first.decision_times){
    const day=Math.floor(at/86_400_000);
    byDay.set(day,(byDay.get(day)||0)+1);
  }
  assert.equal(byDay.size,30);
  assert.ok([...byDay.values()].every(count=>count===2));
});

test('symbol-day sampling supports one, three and all six decisions without looking at labels',()=>{
  const intervalMs=4*60*60_000;
  const start=Date.UTC(2026,0,1)+15*60_000-1;
  const all=Array.from({length:12*6},(_,index)=>start+index*intervalMs);
  const one=selectSymbolDecisionTimes(all,'ETHUSDT',1);
  const three=selectSymbolDecisionTimes(all,'SOLUSDT',3);
  const six=selectSymbolDecisionTimes(all,'BNBUSDT',6);
  assert.equal(one.decision_times.length,12);
  assert.equal(three.decision_times.length,36);
  assert.equal(six.decision_times.length,72);
  assert.equal(new Set(six.selected_slots_utc_4h).size,6);
  assert.equal(one.method,'FIXED_SYMBOL_HASHED_UTC_DAY_SLOT_SUBSAMPLE_V1');
});

test('page plans and cohort sampling reject malformed time grids and unsupported sampling rates',()=>{
  assert.throws(()=>createBinanceKlinePageWindows({
    startTime:1,endTime:1001,intervalMs:60_000,pageLimit:1000
  }),/BINANCE_KLINE_PAGE_PLAN_ARGUMENTS_INVALID/);
  assert.throws(()=>selectSymbolDecisionTimes([1,2,3,4,5,6],'BTCUSDT',2),
    /NEURAL_COHORT_DECISION_SAMPLING_ARGUMENTS_INVALID/);
  assert.throws(()=>selectSymbolDecisionTimes(
    Array.from({length:12},(_,i)=>i*4*60*60_000),'BTCUSDT',4
  ),/NEURAL_COHORT_DECISION_SAMPLING_ARGUMENTS_INVALID/);
});
