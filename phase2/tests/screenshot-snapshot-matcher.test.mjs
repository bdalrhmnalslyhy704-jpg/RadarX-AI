import test from 'node:test';
import assert from 'node:assert/strict';
import {
  matchUserScreenshotCapture,
  SCREENSHOT_MATCH_POLICY
} from '../core/screenshot-snapshot-matcher.mjs';

const INTERVAL=5*60_000;
const BASE_VOLUME=1250;
function candles(count,{start=0,price=100,step=0,quoteVolume=1000,gapIndex=null}={}){
  const out=[];
  for(let i=0;i<count;i++){
    if(i===gapIndex)continue;
    const openTime=start+i*INTERVAL;
    const close=price+i*step;
    out.push({
      openTime,closeTime:openTime+INTERVAL-1,
      open:close,high:close+2,low:close-2,close,
      volume:BASE_VOLUME,quoteVolume,closed:true
    });
  }
  return out;
}
function snapshotFrom(rows,index){
  const prior=rows[index-288].close;
  const window=rows.slice(index-287,index+1);
  return {
    source_row:1,pair:'AAAUSDT',
    price:rows[index].close,
    change_24h_pct:(rows[index].close/prior-1)*100,
    high_24h:Math.max(...window.map(row=>row.high)),
    low_24h:Math.min(...window.map(row=>row.low)),
    base_volume_24h:window.reduce((sum,row)=>sum+row.volume,0),
    quote_volume_24h_usdt:window.reduce((sum,row)=>sum+row.quoteVolume,0)
  };
}

test('finds an exact screenshot match from 288 complete closed 5m candles',()=>{
  const rows=candles(400,{price:100,step:0.01});
  const capture=snapshotFrom(rows,350);
  const report=matchUserScreenshotCapture(capture,rows);
  assert.equal(report.source_row,1);
  assert.equal(report.symbol,'AAAUSDT');
  assert.equal(report.high_confidence_match,true);
  assert.ok(report.best_match);
  assert.equal(report.best_match.close_at,rows[350].closeTime);
  assert.equal(report.best_match.price,capture.price);
  assert.equal(report.best_match.change_24h_pct,capture.change_24h_pct);
  assert.equal(report.best_match.high_24h,capture.high_24h);
  assert.equal(report.best_match.low_24h,capture.low_24h);
  assert.equal(report.best_match.base_volume_24h,capture.base_volume_24h);
  assert.equal(report.best_match.quote_volume_24h_usdt,capture.quote_volume_24h_usdt);
  assert.equal(report.best_match.errors.base_volume_ratio,1);
  assert.equal(report.best_match.no_future_data,true);
  assert.equal(report.training_label,false);
  assert.equal(SCREENSHOT_MATCH_POLICY.event_label,false);
});

test('does not synthesize a 24h window across missing candles and resumes after a full contiguous window',()=>{
  const rows=candles(650,{price:20,step:0.002,gapIndex:220});
  const capture=snapshotFrom(rows,600);
  const report=matchUserScreenshotCapture(capture,rows);
  assert.ok(report.evaluated_rolling_windows>0);
  assert.ok(report.top_matches.every(match=>match.no_future_data===true));
  assert.ok(report.top_matches.every(match=>match.close_at>=rows[509].closeTime));
});

test('poor price/change/volume alignment is rejected rather than promoted as a match',()=>{
  const rows=candles(400,{price:50,step:0.001});
  const capture={...snapshotFrom(rows,350),price:80,change_24h_pct:90,base_volume_24h:8_000_000,quote_volume_24h_usdt:8_000_000};
  const report=matchUserScreenshotCapture(capture,rows);
  assert.equal(report.high_confidence_match,false);
  assert.equal(report.best_match,null);
  assert.ok(report.top_matches.length>0);
});

test('a near score cannot bypass a failed individual volume tolerance',()=>{
  const rows=candles(400,{price:100,step:0,quoteVolume:1000});
  const capture={...snapshotFrom(rows,350),base_volume_24h:BASE_VOLUME*288*2};
  const report=matchUserScreenshotCapture(capture,rows);
  assert.equal(report.best_match,null);
  assert.equal(report.best_ranked_match.eligible,false);
  assert.equal(report.high_confidence_match,false);
  assert.ok(report.top_matches.length>0);
});

test('missing source price or quote volume produces no false match',()=>{
  const rows=candles(400);
  const report=matchUserScreenshotCapture({source_row:4,pair:'AAAUSDT',price:100,change_24h_pct:5},rows);
  assert.equal(report.best_match,null);
  assert.equal(report.high_confidence_match,false);
  assert.equal(report.top_matches.length,0);
});

test('flat repeated 24h snapshots are marked ambiguous instead of high-confidence timestamps',()=>{
  const rows=candles(700,{price:100,step:0,quoteVolume:1000});
  const capture=snapshotFrom(rows,500);
  const report=matchUserScreenshotCapture(capture,rows);
  assert.ok(report.best_match);
  assert.equal(report.timestamp_ambiguous,true);
  assert.ok(report.best_alternative_match);
  assert.equal(report.high_confidence_match,false);
  assert.equal(report.interpretation,'MULTIPLE_SEPARATED_TIME_WINDOWS_MATCH_SIMILARLY_TIMESTAMP_REMAINS_AMBIGUOUS');
});
