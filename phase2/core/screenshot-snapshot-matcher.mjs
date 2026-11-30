const FIVE_MINUTES_MS=5*60_000;
const WINDOW_BARS=288;
const DAY_MS=WINDOW_BARS*FIVE_MINUTES_MS;

const finite=value=>{
  if(value===null||value===undefined||value===''||typeof value==='boolean')return null;
  const n=Number(value);
  return Number.isFinite(n)?n:null;
};
const pctError=(actual,observed)=>actual>0&&observed>0?Math.abs(actual/observed-1)*100:null;
const round=(value,digits=4)=>Number.isFinite(value)?Number(value.toFixed(digits)):null;

function normalizeCandles(candles){
  const rows=(Array.isArray(candles)?candles:[]).map(row=>{
    const openTime=finite(row?.openTime??row?.open_time??row?.t??row?.[0]);
    const closeTime=finite(row?.closeTime??row?.close_time??row?.T??row?.[6]);
    const open=finite(row?.open??row?.o??row?.[1]);
    const high=finite(row?.high??row?.h??row?.[2]);
    const low=finite(row?.low??row?.l??row?.[3]);
    const close=finite(row?.close??row?.c??row?.[4]);
    const quoteVolume=finite(row?.quoteVolume??row?.quote_volume??row?.[7]);
    if(row?.closed===false||openTime===null||closeTime===null||open===null||
      high===null||low===null||close===null||quoteVolume===null||
      open<=0||close<=0||low<=0||high<Math.max(open,close)||low>Math.min(open,close))return null;
    return {openTime,closeTime,open,high,low,close,quoteVolume};
  }).filter(Boolean).sort((a,b)=>a.openTime-b.openTime);
  const deduped=[];
  for(const row of rows){
    if(deduped.length&&deduped.at(-1).openTime===row.openTime)deduped[deduped.length-1]=row;
    else deduped.push(row);
  }
  return deduped;
}

function rollingWindowSnapshots(candles){
  const rows=normalizeCandles(candles);
  const prefix=new Array(rows.length+1).fill(0);
  for(let i=0;i<rows.length;i++)prefix[i+1]=prefix[i]+rows[i].quoteVolume;
  const maxDeque=[],minDeque=[],out=[];
  let maxHead=0,minHead=0;
  for(let i=0;i<rows.length;i++){
    while(maxDeque.length>maxHead&&rows[maxDeque.at(-1)].high<=rows[i].high)maxDeque.pop();
    maxDeque.push(i);
    while(minDeque.length>minHead&&rows[minDeque.at(-1)].low>=rows[i].low)minDeque.pop();
    minDeque.push(i);
    const start=i-WINDOW_BARS+1,prior=i-WINDOW_BARS;
    while(maxDeque.length>maxHead&&maxDeque[maxHead]<start)maxHead++;
    while(minDeque.length>minHead&&minDeque[minHead]<start)minHead++;
    if(start<0||prior<0)continue;
    const contiguous=rows[i].openTime-rows[prior].openTime===DAY_MS&&
      rows[i].closeTime-rows[prior].closeTime===DAY_MS;
    if(!contiguous)continue;
    let hasGap=false;
    for(let j=prior+1;j<=i;j++){
      if(rows[j].openTime-rows[j-1].openTime!==FIVE_MINUTES_MS){hasGap=true;break;}
    }
    if(hasGap)continue;
    const priorClose=rows[prior].close;
    if(!(priorClose>0))continue;
    const quoteVolume=prefix[i+1]-prefix[start];
    out.push({
      close_at:rows[i].closeTime,
      price:rows[i].close,
      change_24h_pct:(rows[i].close/priorClose-1)*100,
      high_24h:rows[maxDeque[maxHead]].high,
      low_24h:rows[minDeque[minHead]].low,
      quote_volume_24h_usdt:quoteVolume,
      bars:WINDOW_BARS,
      no_future_data:true
    });
  }
  return out.filter(Boolean);
}

function scoreSnapshot(snapshot,capture){
  const price=finite(capture?.price);
  const change=finite(capture?.change_24h_pct??capture?.change);
  const high=finite(capture?.high_24h??capture?.high);
  const low=finite(capture?.low_24h??capture?.low);
  const quoteVolume=finite(capture?.quote_volume_24h_usdt??capture?.quote_volume_24h);
  if(!(price>0)||change===null||!(quoteVolume>0))return null;
  const errors={
    price_pct:pctError(snapshot.price,price),
    change_percentage_points:Math.abs(snapshot.change_24h_pct-change),
    high_pct:high>0?pctError(snapshot.high_24h,high):null,
    low_pct:low>0?pctError(snapshot.low_24h,low):null,
    quote_volume_abs_log_ratio:Math.abs(Math.log(snapshot.quote_volume_24h_usdt/quoteVolume))
  };
  const terms=[
    errors.price_pct===null?null:errors.price_pct/0.50,
    errors.change_percentage_points/2,
    errors.high_pct===null?null:errors.high_pct/2.0,
    errors.low_pct===null?null:errors.low_pct/2.0,
    errors.quote_volume_abs_log_ratio/0.22
  ].filter(Number.isFinite);
  const score=terms.length?Math.sqrt(terms.reduce((sum,x)=>sum+x*x,0)/terms.length):Infinity;
  const eligible=errors.price_pct!==null&&errors.price_pct<=0.75&&
    errors.change_percentage_points<=2.5&&
    (errors.high_pct===null||errors.high_pct<=2.5)&&
    (errors.low_pct===null||errors.low_pct<=2.5)&&
    errors.quote_volume_abs_log_ratio<=0.30;
  return {...snapshot,score:round(score,4),errors:{
    price_pct:round(errors.price_pct),change_percentage_points:round(errors.change_percentage_points),
    high_pct:round(errors.high_pct),low_pct:round(errors.low_pct),
    quote_volume_ratio:round(snapshot.quote_volume_24h_usdt/quoteVolume,4),
    quote_volume_abs_log_ratio:round(errors.quote_volume_abs_log_ratio,4)
  },eligible};
}

/**
 * Matches an untimed Binance screenshot row to rolling 24h observations rebuilt
 * from completed 5m Spot candles. A match is a timestamp hypothesis only;
 * it is never itself an event label or a training example.
 */
export function matchUserScreenshotCapture(capture,candles,{topMatches=5,maxScore=2.5}={}){
  const snapshots=rollingWindowSnapshots(candles);
  const matches=snapshots.map(row=>scoreSnapshot(row,capture)).filter(Boolean)
    .sort((a,b)=>a.score-b.score);
  const best=matches[0]||null;
  return {
    source_row:Number(capture?.source_row)||null,
    symbol:String(capture?.pair??capture?.symbol??'').toUpperCase()||null,
    best_match:best&&best.score<=maxScore?best:null,
    high_confidence_match:Boolean(best?.eligible&&best.score<=1.25),
    top_matches:matches.slice(0,Math.max(1,Math.min(20,Math.trunc(topMatches)||5))),
    evaluated_rolling_windows:snapshots.length,
    source_capture_timestamp_known:false,
    interpretation:'MATCHED_TIMESTAMP_IS_A_HYPOTHESIS_NOT_A_VERIFIED_SCREENSHOT_TIMESTAMP',
    training_label:false
  };
}

export const SCREENSHOT_MATCH_POLICY=Object.freeze({
  timeframe:'5m',
  rolling_window_hours:24,
  complete_candles_only:true,
  price_tolerance_pct:0.75,
  change_tolerance_percentage_points:2.5,
  high_low_tolerance_pct:2.5,
  quote_volume_log_tolerance:0.30,
  high_confidence_max_score:1.25,
  event_label:false,
  model_training_input:false
});
