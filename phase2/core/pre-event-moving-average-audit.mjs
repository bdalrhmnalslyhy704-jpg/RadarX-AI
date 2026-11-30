const MINUTE_MS=60_000;
const FIVE_MINUTE_MS=5*MINUTE_MS;
const HOUR_MS=60*MINUTE_MS;
const FOUR_HOUR_MS=4*HOUR_MS;
const PERIODS=Object.freeze([7,25,99]);

const finite=value=>{
  if(value===null||value===undefined||value===''||typeof value==='boolean')return null;
  const n=Number(value);
  return Number.isFinite(n)?n:null;
};
const iso=value=>new Date(value).toISOString();

function normalizeClosedRows(input,intervalMs){
  const rows=(Array.isArray(input)?input:[]).map(row=>{
    const openTime=finite(row?.openTime??row?.open_time??row?.t);
    const closeTime=finite(row?.closeTime??row?.close_time??row?.T);
    const open=finite(row?.open??row?.o);
    const high=finite(row?.high??row?.h);
    const low=finite(row?.low??row?.l);
    const close=finite(row?.close??row?.c);
    if(row?.closed===false||openTime===null||closeTime===null||open===null||
       high===null||low===null||close===null||openTime<0||
       Math.abs(closeTime-(openTime+intervalMs-1))>1||
       !(open>0)||!(close>0)||!(low>0)||high<Math.max(open,close)||
       low>Math.min(open,close))return null;
    return {openTime,closeTime,open,high,low,close};
  }).filter(Boolean).sort((a,b)=>a.openTime-b.openTime);
  const deduped=[];
  for(const row of rows){
    if(deduped.length&&deduped.at(-1).openTime===row.openTime)deduped[deduped.length-1]=row;
    else deduped.push(row);
  }
  return deduped;
}

function aggregateHourlyToFourHours(hourlyRows){
  const buckets=new Map();
  for(const row of hourlyRows){
    const bucketStart=Math.floor(row.openTime/FOUR_HOUR_MS)*FOUR_HOUR_MS;
    if(!buckets.has(bucketStart))buckets.set(bucketStart,[]);
    buckets.get(bucketStart).push(row);
  }
  const out=[];
  for(const [bucketStart,group] of [...buckets.entries()].sort((a,b)=>a[0]-b[0])){
    group.sort((a,b)=>a.openTime-b.openTime);
    if(group.length!==4)continue;
    const contiguous=group.every((row,index)=>
      row.openTime===bucketStart+index*HOUR_MS&&
      Math.abs(row.closeTime-(row.openTime+HOUR_MS-1))<=1);
    if(!contiguous)continue;
    out.push({
      openTime:bucketStart,
      closeTime:bucketStart+FOUR_HOUR_MS-1,
      open:group[0].open,
      high:Math.max(...group.map(row=>row.high)),
      low:Math.min(...group.map(row=>row.low)),
      close:group[3].close
    });
  }
  return out;
}

function continuous(rows,intervalMs){
  for(let index=1;index<rows.length;index++){
    if(rows[index].openTime-rows[index-1].openTime!==intervalMs)return false;
  }
  return true;
}

function evaluateMovingAverages(rows,intervalMs,asOf){
  const known=rows.filter(row=>row.closeTime<asOf);
  const latest=known.at(-1)||null;
  const periods={};
  for(const period of PERIODS){
    const tail=known.slice(-period);
    const ready=tail.length===period&&continuous(tail,intervalMs);
    const ma=ready?tail.reduce((sum,row)=>sum+row.close,0)/period:null;
    const distance=ready&&ma>0?(latest.close/ma-1)*100:null;
    periods['ma'+period]={
      ready,
      value:ma===null?null:Number(ma.toFixed(10)),
      distance_pct:distance===null?null:Number(distance.toFixed(5)),
      price_above:ready?latest.close>ma:null
    };
  }
  const allReady=PERIODS.every(period=>periods['ma'+period].ready);
  const stack=allReady
    ?latest.close>periods.ma7.value&&periods.ma7.value>periods.ma25.value&&periods.ma25.value>periods.ma99.value
    :null;
  return {
    ready:latest!==null,
    sample_count:known.length,
    latest_close_at:latest?iso(latest.closeTime):null,
    latest_close:latest?.close??null,
    periods,
    bullish_sma_7_25_99_stack:stack,
    interval_ms:intervalMs,
    as_of:iso(asOf),
    no_future_data_used:known.every(row=>row.closeTime<asOf)
  };
}

/**
 * Retrospective diagnostic only. It calculates simple moving averages from
 * completed candles strictly before each lead-time cutoff. It never changes
 * RadarX detector gates or emits a prediction.
 */
export function buildPreEventMovingAverageAudit({
  fiveMinuteCandles=[],
  hourlyCandles=[],
  eventAt,
  leadMinutes=[240,60,30,15,5]
}={}){
  const at=finite(eventAt);
  const leads=[...new Set((Array.isArray(leadMinutes)?leadMinutes:[])
    .map(Number).filter(value=>Number.isFinite(value)&&value>0&&value<=24*60))].sort((a,b)=>b-a);
  if(at===null||at<=0)throw new Error('PRE_EVENT_MA_EVENT_TIME_REQUIRED');
  if(!leads.length)throw new Error('PRE_EVENT_MA_LEAD_TIMES_REQUIRED');
  const five=normalizeClosedRows(fiveMinuteCandles,FIVE_MINUTE_MS);
  const hourly=normalizeClosedRows(hourlyCandles,HOUR_MS);
  const fourHour=aggregateHourlyToFourHours(hourly);
  const frames=[
    ['5m',five,FIVE_MINUTE_MS],
    ['1h',hourly,HOUR_MS],
    ['4h',fourHour,FOUR_HOUR_MS]
  ];
  return {
    schema_version:'RADARX_PRE_EVENT_SMA_AUDIT_V1',
    event_at:iso(at),
    method:'SIMPLE_MOVING_AVERAGES_OF_CLOSED_CANDLES_ONLY',
    periods:[...PERIODS],
    lead_minutes:leads,
    snapshots:leads.map(lead=>{
      const asOf=at-lead*MINUTE_MS;
      const timeframes=Object.fromEntries(frames.map(([key,rows,intervalMs])=>
        [key,evaluateMovingAverages(rows,intervalMs,asOf)]));
      return {lead_minutes:lead,cutoff_at:iso(asOf),timeframes};
    }),
    limits:{
      screenshot_chart_timeframe_missing_for_most_rows:true,
      screenshot_ma_type_unspecified:true,
      computed_sma_is_research_proxy_not_exact_screenshot_ma:true,
      no_future_candle_used:true,
      live_detector_thresholds_changed:false
    }
  };
}
