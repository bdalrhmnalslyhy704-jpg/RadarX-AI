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
function confusion(rows,patternKey){
  const positive=rows.filter(row=>row.positive_event===true);
  const negative=rows.filter(row=>row.positive_event===false);
  const tp=positive.filter(row=>row.patterns[patternKey]===true).length;
  const fn=positive.length-tp;
  const fp=negative.filter(row=>row.patterns[patternKey]===true).length;
  const tn=negative.length-fp;
  const pct=(n,d)=>d?Number((100*n/d).toFixed(2)):null;
  return {
    cases:rows.length,positive_events:positive.length,negative_cases:negative.length,
    pattern_positive_cases:tp+fp,true_positive_cases:tp,false_positive_cases:fp,
    false_negative_cases:fn,true_negative_cases:tn,
    positive_event_recall_pct:pct(tp,positive.length),
    negative_case_specificity_pct:pct(tn,negative.length),
    negative_case_false_positive_rate_pct:pct(fp,negative.length),
    event_precision_pct:pct(tp,tp+fp)
  };
}

/**
 * Small-sample exploratory test of a source-motivated MA transition:
 * 5m close above SMA7 and SMA25 while 1h and 4h closes remain below SMA99.
 * This is a research descriptor, not an approved detector gate.
 */
export function buildPreEventMovingAveragePatternAudit(cases=[],{leadMinutes=[240,60,30,15,5]}={}){
  const leads=[...new Set((Array.isArray(leadMinutes)?leadMinutes:[])
    .map(Number).filter(value=>Number.isFinite(value)&&value>0&&value<=24*60))].sort((a,b)=>b-a);
  const complete=(Array.isArray(cases)?cases:[]).filter(row=>
    row?.forensics?.outcomes?.complete_24h===true&&
    typeof row?.anchorMarker==='string'&&
    typeof row?.cohort==='string');
  const labeled=complete.map(row=>({
    symbol:String(row.symbol??'').toUpperCase(),
    cohort:String(row.cohort).toUpperCase(),
    positive_event:row.anchorMarker==='FIRST_4PCT_RANGE_BREAK_WITH_8PCT_24H_FOLLOW_THROUGH',
    snapshots:row.forensics?.moving_average_audit?.snapshots??[]
  }));
  const byLead={};
  for(const lead of leads){
    const rows=labeled.map(row=>{
      const snap=row.snapshots.find(item=>item.lead_minutes===lead);
      const frames=snap?.timeframes??{};
      const five=frames['5m'],hour=frames['1h'],four=frames['4h'];
      const required=[
        five?.ready===true,hour?.ready===true,four?.ready===true,
        five?.periods?.ma7?.ready===true,five?.periods?.ma25?.ready===true,
        hour?.periods?.ma99?.ready===true,four?.periods?.ma99?.ready===true
      ].every(Boolean);
      const pattern=required&&
        five.periods.ma7.price_above===true&&five.periods.ma25.price_above===true&&
        hour.periods.ma99.price_above===false&&four.periods.ma99.price_above===false;
      return {...row,ready:required,patterns:{mtf_short_reclaim_while_1h_4h_below_sma99:pattern}};
    }).filter(row=>row.ready);
    const patternKey='mtf_short_reclaim_while_1h_4h_below_sma99';
    const byCohort={};
    for(const cohort of [...new Set(rows.map(row=>row.cohort))].sort())
      byCohort[cohort]=confusion(rows.filter(row=>row.cohort===cohort),patternKey);
    byLead[String(lead)]={
      lead_minutes_before_ex_post_anchor:lead,
      ready_cases:rows.length,
      pattern:'5m close > SMA7 and SMA25; 1h close < SMA99; 4h close < SMA99',
      all_cases:confusion(rows,patternKey),
      by_cohort:byCohort,
      examples:rows.filter(row=>row.patterns[patternKey]).map(row=>({
        symbol:row.symbol,cohort:row.cohort,positive_event:row.positive_event
      }))
    };
  }
  return {
    schema_version:'RADARX_PRE_EVENT_MA_PATTERN_AUDIT_V1',
    interpretation:'EXPLORATORY_CASE_LEVEL_DIAGNOSTIC_NOT_AN_OUT_OF_SAMPLE_TEST',
    sample_cases:complete.length,
    label:'first 4% range break with at least 8% 24h follow-through; exact trade-crossing timestamp unavailable',
    leads:byLead,
    limitations:{
      selected_from_small_research_cohort:true,
      screenshot_capture_time_unknown:true,
      source_ma_type_not_specified:true,
      timeframe_for_most_screenshots_not_specified:true,
      simple_moving_average_used_as_research_proxy:true,
      no_detector_gate_or_neural_training_label_changed:true,
      not_trade_precision_or_profitability:true
    }
  };
}

export function buildPreEventMovingAverageAudit({
  fiveMinuteCandles=[],
  hourlyCandles=[],
  fourHourCandles=[],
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
  const directFourHour=normalizeClosedRows(fourHourCandles,FOUR_HOUR_MS);
  const fourHour=directFourHour.length?directFourHour:aggregateHourlyToFourHours(hourly);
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
