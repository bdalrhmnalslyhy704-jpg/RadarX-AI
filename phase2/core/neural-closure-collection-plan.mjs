const DAY_SLOTS=6;
const FOUR_HOURS_MS=4*60*60_000;
const DECISION_OFFSET_MS=15*60_000-1;

export function createBinanceKlinePageWindows({
  startTime,endTime,intervalMs,pageLimit=1000
}={}){
  if(!Number.isSafeInteger(startTime)||!Number.isSafeInteger(endTime)||
    !Number.isSafeInteger(intervalMs)||intervalMs<=0||
    !Number.isInteger(pageLimit)||pageLimit<1||pageLimit>1000||
    endTime<startTime||(endTime-startTime)%intervalMs!==0)
    throw new TypeError('BINANCE_KLINE_PAGE_PLAN_ARGUMENTS_INVALID');
  const expectedCandles=(endTime-startTime)/intervalMs+1;
  const pageCount=Math.ceil(expectedCandles/pageLimit);
  return Array.from({length:pageCount},(_,index)=>{
    const pageStart=startTime+index*pageLimit*intervalMs;
    const pageEnd=Math.min(endTime,pageStart+(pageLimit-1)*intervalMs);
    return {
      index,start_time:pageStart,end_time:pageEnd,
      expected_candles:Math.floor((pageEnd-pageStart)/intervalMs)+1
    };
  });
}

function stableSymbolHash(value){
  let hash=2166136261;
  for(const character of String(value).trim().toUpperCase()){
    hash^=character.codePointAt(0);
    hash=Math.imul(hash,16777619)>>>0;
  }
  return hash>>>0;
}

/**
 * Select a fixed number of non-overlapping four-hour decisions per UTC day.
 * A stable per-symbol hash distributes pairs across all six daily slots, while
 * each symbol keeps the same time-of-day sampling slots across the chronology.
 */
export function selectSymbolDecisionTimes(
  decisionTimes,symbol,decisionsPerUtcDay=6
){
  if(!Array.isArray(decisionTimes)||decisionTimes.length===0||
    decisionTimes.length%DAY_SLOTS!==0||
    decisionTimes.some((value,index)=>
      !Number.isSafeInteger(value)||
      value%FOUR_HOURS_MS!==DECISION_OFFSET_MS||
      (index>0&&value-decisionTimes[index-1]!==FOUR_HOURS_MS))||
    typeof symbol!=='string'||!symbol.trim()||
    ![1,2,3,6].includes(decisionsPerUtcDay))
    throw new TypeError('NEURAL_COHORT_DECISION_SAMPLING_ARGUMENTS_INVALID');
  const slotsPerSelectionGroup=DAY_SLOTS/decisionsPerUtcDay;
  const hash=stableSymbolHash(symbol);
  const phase=hash%slotsPerSelectionGroup;
  const selectedSlots=Array.from({length:DAY_SLOTS},(_,slot)=>slot)
    .filter(slot=>slot%slotsPerSelectionGroup===phase);
  const selectedSlotSet=new Set(selectedSlots);
  const selected=decisionTimes.filter((_,index)=>
    selectedSlotSet.has(index%DAY_SLOTS));
  return {
    decision_times:selected,
    selected_slots_utc_4h:selectedSlots,
    decisions_per_symbol_per_utc_day:decisionsPerUtcDay,
    full_decisions_per_symbol_per_utc_day:DAY_SLOTS,
    symbol_hash32:hash,
    method:'FIXED_SYMBOL_HASHED_UTC_DAY_SLOT_SUBSAMPLE_V1',
    temporal_stride_hours:24/decisionsPerUtcDay
  };
}
