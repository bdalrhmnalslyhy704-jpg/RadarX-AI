import test from 'node:test';
import assert from 'node:assert/strict';
import {
  rollingTickerAt,
  buildMarketRankingAtTime
} from '../tools/eul-full-market-competition-replay.mjs';

const MINUTE=60_000;
const DAY=24*60*MINUTE;

function candle(openTime,quoteVolume,tradeCount){
  return {
    openTime,closeTime:openTime+MINUTE-1,open:1,high:1.02,low:0.98,close:1,
    quoteVolume,tradeCount
  };
}

test('rolling ticker reconstructs 24h sums from sparse closed bars without inventing empty-minute volume',()=>{
  const at=Date.UTC(2026,10,29,22,10);
  const start=at-10*MINUTE;
  const rows=[
    candle(start,10,1),
    candle(start+MINUTE,20,2),
    candle(start+3*MINUTE,30,3),
    candle(start+6*MINUTE,40,4),
    candle(at-MINUTE,50,5)
  ];
  const value=rollingTickerAt(rows,at);
  assert.ok(value);
  assert.equal(value.quoteVolume24h,150);
  assert.equal(value.tradeCount24h,15);
  assert.equal(value.window_candle_count,5);
  assert.equal(value.lastPrice,1);
});

test('historical market ranking selects the strongest low-volume burst through the production priority lane',()=>{
  const at=Date.UTC(2026,10,29,22,10);
  const start=at-DAY-2*MINUTE;
  const names=[
    'MAJORUSDT','HIGHVOLUSDT','EULUSDT','RIVALUSDT',
    'AAAUSDT','BBBUSDT','CCCUSDT','DDDUSDT','EEEUSDT','FFFUSDT','GGGUSDT','HHHUSDT'
  ];
  const universe=names.map(symbol=>({symbol,baseAsset:symbol.slice(0,-4),quoteAsset:'USDT',status:'TRADING'}));
  const specs={
    MAJORUSDT:{baseVolume:5000,baseTrades:1000,lastVolume:5000,lastTrades:1000},
    HIGHVOLUSDT:{baseVolume:1400,baseTrades:10,lastVolume:12000,lastTrades:1000},
    EULUSDT:{baseVolume:250,baseTrades:2,lastVolume:2000,lastTrades:100},
    RIVALUSDT:{baseVolume:230,baseTrades:2,lastVolume:1000,lastTrades:60}
  };
  const marketCandles=new Map();
  for(const symbol of names){
    const spec=specs[symbol]||{baseVolume:1200,baseTrades:12,lastVolume:1200,lastTrades:12};
    const rows=Array.from({length:1442},(_,index)=>{
      const openTime=start+index*MINUTE;
      const final=index===1441;
      return candle(
        openTime,
        final?spec.lastVolume:spec.baseVolume,
        final?spec.lastTrades:spec.baseTrades
      );
    });
    marketCandles.set(symbol,rows);
  }
  const result=buildMarketRankingAtTime({at,universe,marketCandles});
  assert.equal(result.eul.present_in_point_in_time_rows,true);
  assert.equal(result.eul.qualifies_activity_priority,true);
  assert.ok(result.eul.quote_volume_24h_usdt>=300_000);
  assert.ok(result.eul.quote_volume_24h_usdt<750_000);
  assert.equal(result.eul.rank_in_low_volume_activity_competitors,1);
  assert.equal(result.eul.selected_in_reserved_low_volume_lane,true);
  assert.equal(result.eul.selected_independent_of_rotation_cursor,true);
  assert.ok(result.selected_deep_scan_symbols.some(row=>row.symbol==='EULUSDT'));
  assert.ok(result.selected_deep_scan_symbols.length<=8);
  assert.ok(result.low_volume_activity_competitors.some(row=>row.symbol==='RIVALUSDT'));
  assert.ok(result.top_activity_competitors.some(row=>row.symbol==='HIGHVOLUSDT'));
});
