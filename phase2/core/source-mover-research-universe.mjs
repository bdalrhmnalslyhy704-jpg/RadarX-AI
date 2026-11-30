import {isTokenizedSecurityCandidateSymbol} from './market-wide-light-scan.mjs';

const STABLE_BASE_ASSETS=new Set([
  'USDT','USDC','FDUSD','TUSD','BUSD','USDP','DAI','USDE','USDS','USD1',
  'EUR','EURI','AEUR','TRY','BRL','BIDR','IDRT','UAH','RUB','GBP','AUD',
  'BTCB','WBTC','WETH','WBETH','BETH',
  // Binance dollar-pegged/earn-style assets are not directional altcoin controls.
  'XUSD','RLUSD','U','BFUSD'
]);
const NON_CRYPTO_BASE_ASSETS=new Set([
  'KSTRB','RE',
  // Binance Earn balance/receipt products rather than comparable public altcoins.
  'RWUSD','LDUSDT','AVGOB','SPCXB'
]);

export function isDirectionalResearchBaseAsset(baseAsset){
  const base=String(baseAsset??'').trim().toUpperCase();
  if(!base||STABLE_BASE_ASSETS.has(base)||NON_CRYPTO_BASE_ASSETS.has(base))return false;
  if(/(UP|DOWN|BULL|BEAR|[2356]L|[2356]S)$/.test(base))return false;
  return true;
}

export function selectMatchedResearchControls(coins,{
  excludedSymbols=[],
  targetQuoteVolume=750_000,
  minQuoteVolume=750_000,
  minMonthlyReturnPct=-10,
  maxMonthlyReturnPct=10,
  minDailyHistoryCandles=45,
  maxControls=24
}={}){
  const excluded=new Set((excludedSymbols instanceof Set?[...excludedSymbols]:excludedSymbols)
    .map(value=>String(value).trim().toUpperCase()));
  const target=Number(targetQuoteVolume);
  const qvTarget=Number.isFinite(target)&&target>0?target:minQuoteVolume;
  const selected=(Array.isArray(coins)?coins:[]).filter(row=>{
    const base=String(row?.baseAsset??'').trim().toUpperCase();
    const symbol=String(row?.symbol??'').trim().toUpperCase();
    const qv=Number(row?.quoteVolume24h);
    const monthly=Number(row?.monthlyReturnPct);
    const age=Number(row?.dailyCandlesAvailable);
    return symbol&&!excluded.has(symbol)&&isDirectionalResearchBaseAsset(base)&&
      Number.isFinite(qv)&&qv>=minQuoteVolume&&
      Number.isFinite(monthly)&&monthly>=minMonthlyReturnPct&&monthly<=maxMonthlyReturnPct&&
      Number.isFinite(age)&&age>=minDailyHistoryCandles;
  });
  selected.sort((a,b)=>
    Math.abs(Math.log10(Math.max(1,Number(a.quoteVolume24h)))-Math.log10(qvTarget))-
    Math.abs(Math.log10(Math.max(1,Number(b.quoteVolume24h)))-Math.log10(qvTarget))
  );
  return selected.slice(0,Math.max(0,Math.trunc(Number(maxControls)||0)));
}

export const RESEARCH_CONTROL_POLICY=Object.freeze({
  quote_asset:'USDT',
  min_quote_volume_usdt:750_000,
  monthly_return_pct_min:-10,
  monthly_return_pct_max:10,
  min_daily_history_candles:45,
  max_controls:24,
  exclude_stable_and_usd_yield_products:true,
  exclude_tokenized_securities:true,
  exclude_leveraged_tokens:true,
  match_quote_volume_to_candidate_median:true
});


function stableResearchHash(value) {
  let hash = 0x811c9dc5;
  for (const char of String(value ?? '')) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}
export function selectIndependentResearchControls(coins, {
  excludedSymbols = [], targetQuoteVolume = 750_000, minQuoteVolume = 750_000,
  minDailyHistoryCandles = 45, maxControls = 100,
  seed = 'RADARX_BUILD224_INDEPENDENT_CONTROL_V1'
} = {}) {
  const excluded = new Set((excludedSymbols instanceof Set ? [...excludedSymbols] : excludedSymbols)
    .map(value => String(value).trim().toUpperCase()));
  const target = Number(targetQuoteVolume);
  const qvTarget = Number.isFinite(target) && target > 0 ? target : minQuoteVolume;
  const selected = (Array.isArray(coins) ? coins : []).filter(row => {
    const base = String(row?.baseAsset ?? '').trim().toUpperCase();
    const symbol = String(row?.symbol ?? '').trim().toUpperCase();
    const quote = String(row?.quoteAsset ?? 'USDT').trim().toUpperCase();
    const qv = Number(row?.quoteVolume24h);
    const age = Number(row?.dailyCandlesAvailable);
    return /^[A-Z0-9]{5,20}USDT$/.test(symbol) && quote === 'USDT' &&
      !excluded.has(symbol) && isDirectionalResearchBaseAsset(base) &&
      !isTokenizedSecurityCandidateSymbol(symbol) &&
      Number.isFinite(qv) && qv >= Number(minQuoteVolume) &&
      Number.isFinite(age) && age >= Number(minDailyHistoryCandles);
  });
  selected.sort((a, b) => {
    const distanceA = Math.abs(Math.log10(Math.max(1, Number(a.quoteVolume24h))) - Math.log10(qvTarget));
    const distanceB = Math.abs(Math.log10(Math.max(1, Number(b.quoteVolume24h))) - Math.log10(qvTarget));
    return distanceA - distanceB ||
      stableResearchHash(String(seed) + ':' + String(a.symbol).toUpperCase()) -
      stableResearchHash(String(seed) + ':' + String(b.symbol).toUpperCase());
  });
  return selected.slice(0, Math.max(0, Math.trunc(Number(maxControls) || 0)));
}
function prepareRandomTimeControlHistory(hourlyCandles, lookbackBars, forwardBars) {
  const history=(Array.isArray(hourlyCandles)?hourlyCandles:[])
    .filter(row=>row&&Number.isFinite(Number(row.openTime))&&
      Number.isFinite(Number(row.closeTime))&&Number.isFinite(Number(row.high))&&
      Number.isFinite(Number(row.low))&&Number.isFinite(Number(row.close))&&
      Number(row.close)>0&&Number(row.high)>=Number(row.low))
    .slice().sort((a,b)=>Number(a.openTime)-Number(b.openTime))
    .filter((row,index,all)=>index===0||
      Number(row.openTime)>Number(all[index-1].openTime));
  const lookback=Math.max(12,Math.trunc(Number(lookbackBars)||24));
  const forward=Math.max(4,Math.trunc(Number(forwardBars)||24));
  const hourMs=60*60*1000;
  const validAnchorIndices=[];
  for(let index=lookback;index<history.length-forward;index++){
    const first=index-lookback,last=index+forward;
    let contiguous=true;
    for(let cursor=first;cursor<=last;cursor++){
      const row=history[cursor],open=Number(row?.openTime),close=Number(row?.closeTime);
      if(!Number.isFinite(open)||close!==open+hourMs-1||
        (cursor>first&&open!==Number(history[cursor-1]?.openTime)+hourMs)){
        contiguous=false;break;
      }
    }
    if(contiguous)validAnchorIndices.push(index);
  }
  return {history,lookback,forward,validAnchorIndices};
}

function evaluateRandomTimeControlAnchor(history,index,lookback,forward,diagnostics={}) {
  const current=history[index];
  const prior=history.slice(index-lookback,index);
  const priorBreakRange=history.slice(Math.max(0,index-12),index);
  const future=history.slice(index+1,index+1+forward);
  const priorLow=Math.min(...prior.map(row=>Number(row.low)));
  const priorHigh=Math.max(...priorBreakRange.map(row=>Number(row.high)));
  const futureHigh=future.length?Math.max(...future.map(row=>Number(row.high))):null;
  const close=Number(current.close);
  const rise=priorLow>0?(close/priorLow-1)*100:null;
  const follow=futureHigh>0&&close>0?(futureHigh/close-1)*100:null;
  const rangeBreak=Number.isFinite(priorHigh)&&close>priorHigh*1.001&&
    Number.isFinite(rise)&&rise>=4;
  const confirmed=rangeBreak&&Number.isFinite(follow)&&follow>=8;
  return {
    index,at:Number(current.closeTime)+1,
    marker:confirmed?'FIRST_4PCT_RANGE_BREAK_WITH_8PCT_24H_FOLLOW_THROUGH':
      'RANDOM_TIME_CONTROL_NO_CONFIRMED_EVENT',
    anchorSelectionType:'DETERMINISTIC_RANDOM_TIME',rise,follow,
    diagnostics:{
      selected_index:index,selected_open_time:Number(current.openTime),
      selected_close_time:Number(current.closeTime),
      prior_lookback_bars:prior.length,future_observation_bars:future.length,
      contiguous_window_verified:true,
      anchor_time_selected_without_price_inputs:true,
      event_label_uses_post_anchor_outcomes:true,
      ...diagnostics
    }
  };
}

export function selectDeterministicRandomControlAnchor(hourlyCandles,{
  symbol='',seed='RADARX_BUILD224_INDEPENDENT_CONTROL_V1',
  lookbackBars=24,forwardBars=24
}={}) {
  const prepared=prepareRandomTimeControlHistory(hourlyCandles,lookbackBars,forwardBars);
  const {history,lookback,forward,validAnchorIndices}=prepared;
  if(!validAnchorIndices.length)return {
    rows:history,index:null,at:null,
    marker:history.length<lookback+forward+1
      ?'RANDOM_TIME_CONTROL_INSUFFICIENT_HISTORY'
      :'RANDOM_TIME_CONTROL_NO_CONTIGUOUS_WINDOW',
    anchorSelectionType:'DETERMINISTIC_RANDOM_TIME',
    error:history.length<lookback+forward+1
      ?'INSUFFICIENT_PRE_AND_POST_ANCHOR_HOURLY_HISTORY'
      :'NO_CONTIGUOUS_PRE_AND_POST_ANCHOR_HOURLY_WINDOW',
    diagnostics:{contiguous_window_verified:false,valid_contiguous_anchor_count:0}
  };
  const offset=stableResearchHash(String(seed)+':'+String(symbol).trim().toUpperCase())%
    validAnchorIndices.length;
  const index=validAnchorIndices[offset];
  return {
    rows:history,
    ...evaluateRandomTimeControlAnchor(history,index,lookback,forward,{
      required_hourly_bars:lookback+1+forward,
      valid_contiguous_anchor_count:validAnchorIndices.length
    })
  };
}

/**
 * Select several deterministic, outcome-blind hourly anchors for each control
 * symbol. Every pre/anchor/post window is contiguous and non-overlapping with
 * the other selected windows for the same symbol. Repeated windows are clustered
 * by symbol in downstream interpretation; they are not counted as new assets.
 */
export function selectDeterministicRandomControlAnchors(hourlyCandles,{
  symbol='',seed='RADARX_BUILD224_INDEPENDENT_CONTROL_V1',
  lookbackBars=24,forwardBars=24,maxAnchors=5,minSeparationBars=null
}={}) {
  const prepared=prepareRandomTimeControlHistory(hourlyCandles,lookbackBars,forwardBars);
  const {history,lookback,forward,validAnchorIndices}=prepared;
  const limit=Math.max(0,Math.trunc(Number(maxAnchors)||0));
  if(limit===0)return [];
  const separation=Math.max(lookback+forward+1,
    Math.trunc(Number(minSeparationBars)||lookback+forward+1));
  const symbolKey=String(symbol).trim().toUpperCase();
  const ranked=validAnchorIndices.map(index=>({
    index,
    rank:stableResearchHash(String(seed)+':'+symbolKey+':'+
      String(Number(history[index]?.openTime)))
  })).sort((a,b)=>a.rank-b.rank||a.index-b.index);
  const chosen=[];
  for(const item of ranked){
    if(chosen.every(index=>Math.abs(index-item.index)>=separation)){
      chosen.push(item.index);
      if(chosen.length>=limit)break;
    }
  }
  chosen.sort((a,b)=>a-b);
  return chosen.map((index,ordinal)=>evaluateRandomTimeControlAnchor(
    history,index,lookback,forward,{
      ordinal:ordinal+1,requested_anchor_count:limit,
      min_separation_bars:separation,
      selected_non_overlapping_window:true,
      valid_contiguous_anchor_count:validAnchorIndices.length
    }
  ));
}
export const INDEPENDENT_RESEARCH_CONTROL_POLICY = Object.freeze({
  quote_asset: 'USDT', min_quote_volume_usdt: 750_000,
  min_daily_history_candles: 45, max_controls: 100,
  monthly_return_filter_applied: false,
  control_selection_basis: 'QUOTE_VOLUME_MATCH_AND_CLOSED_HISTORY_ONLY',
  anchor_selection: 'DETERMINISTIC_HASHED_RANDOM_NON_OVERLAPPING_HOURLY_WINDOWS',
  random_time_anchors_per_symbol: 10,
  random_time_anchors_per_control_symbol: 10,
  non_overlapping_control_windows: true,
  event_label: 'POST_ANCHOR_4PCT_RANGE_BREAK_AND_8PCT_24H_FOLLOW_THROUGH',
  exclude_stable_and_usd_yield_products: true,
  exclude_tokenized_securities: true, exclude_leveraged_tokens: true
});
