#!/usr/bin/env node
/**
 * Read-only rolling 30-day Binance Spot USDT move forensics for RadarX Build 224.
 * Closed OHLCV/trade-count/taker-buy quote data only. Historical order-book depth
 * is not available from standard Spot klines; taker-buy ratio is a flow proxy.
 * This is an event-aligned descriptive study, not evidence of predictive accuracy.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {isTokenizedSecurityCandidateSymbol} from '../core/market-wide-light-scan.mjs';
import {buildPreEventMovingAverageAudit,buildPreEventMovingAveragePatternAudit} from '../core/pre-event-moving-average-audit.mjs';
import {isDirectionalResearchBaseAsset,selectMatchedResearchControls,RESEARCH_CONTROL_POLICY,selectIndependentResearchControls,selectDeterministicRandomControlAnchors,INDEPENDENT_RESEARCH_CONTROL_POLICY} from '../core/source-mover-research-universe.mjs';
import {matchUserScreenshotCapture,SCREENSHOT_MATCH_POLICY} from '../core/screenshot-snapshot-matcher.mjs';

const HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com'];
const DAY = 86400000, HOUR = 3600000, M5 = 300000;
const END = Number(process.env.FORENSICS_END_TIME_MS || Date.now());
const DAYS = Math.max(30, Math.min(60, Number(process.env.FORENSICS_DAYS || 30)));
const SCREENSHOT_MATCH_DAYS=Math.max(30,Math.min(180,Number(process.env.FORENSICS_SCREENSHOT_MATCH_DAYS||60)));
const MIN_QV = 750000;
const CONTROL_ANCHOR_SEED=process.env.FORENSICS_CONTROL_ANCHOR_SEED||'RADARX_BUILD224_INDEPENDENT_CONTROL_V1';
const REQUESTED_SYMBOLS = new Set(String(process.env.FORENSICS_SYMBOLS || '').split(',').map(x=>x.trim().toUpperCase()).filter(x=>/^[A-Z0-9]{2,16}USDT$/.test(x)));
const SOURCE_MANIFEST_PATH = process.env.FORENSICS_SOURCE_MANIFEST || '';
const JSON_OUT = process.env.FORENSICS_JSON_PATH || 'monthly-move-forensics.json';
const MD_OUT = process.env.FORENSICS_MARKDOWN_PATH || 'monthly-move-forensics.md';
let requests = 0, rateLimitResponses = 0, fallbackSuccesses = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const num = v => { const x=Number(v); return Number.isFinite(x)?x:null; };
const med = values => { const a=values.map(Number).filter(Number.isFinite).sort((x,y)=>x-y); if(!a.length)return null;const m=Math.floor(a.length/2);return a.length%2?a[m]:(a[m-1]+a[m])/2; };
const avg = values => { const a=values.map(Number).filter(Number.isFinite);return a.length?a.reduce((s,x)=>s+x,0)/a.length:null; };
const pct = (a,b) => Number.isFinite(a)&&Number.isFinite(b)&&b>0?(a/b-1)*100:null;
const rnd = (x,d=3) => Number.isFinite(x)?Number(x.toFixed(d)):null;
const time = x => new Date(x).toISOString();
const fmt = x => Number.isFinite(x)?(x>=0?'+':'')+x.toFixed(2)+'%':'n/a';

async function getJson(route, params={}) {
  const qs = new URLSearchParams();
  Object.entries(params).forEach(([k,v])=>{if(v!==undefined&&v!==null)qs.set(k,String(v));});
  const urlSuffix = qs.toString() ? '?' + qs.toString() : '';
  let last = null;
  for(let attempt=0;attempt<4;attempt++){
    // Freeze the preferred host for this attempt; requests changes inside the loop.
    const preferredHost=(requests+attempt)%HOSTS.length;
    for(let off=0;off<HOSTS.length;off++){
      const hi=(preferredHost+off)%HOSTS.length, controller=new AbortController();
      const timer=setTimeout(()=>controller.abort(),18000);
      try{
        requests++;
        const res=await fetch(HOSTS[hi]+route+urlSuffix,{headers:{accept:'application/json','user-agent':'RadarX-Build224-MonthlyForensics/1.0'},signal:controller.signal});
        if(res.status===429||res.status===418){
          rateLimitResponses++;
          const retry=num(res.headers.get('retry-after'));
          await res.arrayBuffer().catch(()=>null);
          last=new Error('BINANCE_RATE_LIMIT_'+res.status);
          await sleep(retry&&retry>0?Math.min(60000,retry*1000):Math.min(30000,1200*(2**attempt)));
          continue;
        }
        if(!res.ok){
          last=new Error('BINANCE_HTTP_'+res.status+' '+(await res.text()).slice(0,100));
          if([400,403,404,451].includes(res.status))continue;
          await sleep(500*(2**attempt));continue;
        }
        const data=await res.json();
        if(hi>0)fallbackSuccesses++;
        return data;
      }catch(e){last=e;}finally{clearTimeout(timer);}
    }
    await sleep(Math.min(10000,500*(2**attempt)));
  }
  throw last||new Error('BINANCE_REQUEST_FAILED');
}
async function mapLimit(list,limit,fn){
  const out=new Array(list.length);let next=0;
  await Promise.all(Array.from({length:limit},async()=>{while(true){const i=next++;if(i>=list.length)return;try{out[i]=await fn(list[i],i);}catch(e){
    const input=list[i],symbol=typeof input==='string'?input:(input&&typeof input==='object'?input.symbol:null);
    out[i]={...(symbol?{symbol:String(symbol)}:{}),error:String(e&&e.message||e)};
  }}}));
  return out;
}
async function fetchClosedKlineHistory(symbol,start,end){
  const rows=[];let cursor=Math.floor(start/M5)*M5,pages=0;
  const maxPages=Math.min(200,Math.max(1,Math.ceil((end-cursor+1)/(1000*M5))+2));
  while(cursor<=end&&pages<maxPages){
    const raw=await getJson('/api/v3/klines',{symbol,interval:'5m',limit:1000,startTime:cursor,endTime:end});
    if(!Array.isArray(raw)||raw.length===0)break;
    rows.push(...raw);pages++;
    const lastOpen=num(raw.at(-1)?.[0]);
    if(lastOpen===null||lastOpen<cursor)throw new Error('SCREENSHOT_MATCH_KLINE_PAGINATION_STALLED');
    cursor=lastOpen+M5;
    if(raw.length<1000)break;
  }
  const candles=rows.map(row=>{
    if(!Array.isArray(row)||row.length<11)return null;
    const candle={openTime:num(row[0]),open:num(row[1]),high:num(row[2]),low:num(row[3]),
      close:num(row[4]),volume:num(row[5]),closeTime:num(row[6]),quoteVolume:num(row[7]),
      closed:num(row[6])!==null&&num(row[6])<END};
    if(Object.values(candle).some(value=>value===null)||candle.closed!==true||candle.open<=0||candle.close<=0||
      candle.high<candle.low||candle.volume<0||candle.quoteVolume<0)return null;
    return candle;
  }).filter(Boolean).sort((a,b)=>a.openTime-b.openTime)
    .filter((row,index,all)=>!index||row.openTime>all[index-1].openTime);
  return {symbol,interval:'5m',requested_start:start,requested_end:end,pages,rows:candles.length,candles,
    complete:pages>0&&candles.length>=Math.floor((end-start)/M5)*0.90};
}
function klines(raw, intervalMs){
  return (Array.isArray(raw)?raw:[]).map(r=>{
    if(!Array.isArray(r)||r.length<11)return null;
    const c={openTime:num(r[0]),open:num(r[1]),high:num(r[2]),low:num(r[3]),close:num(r[4]),volume:num(r[5]),closeTime:num(r[6]),quoteVolume:num(r[7]),trades:num(r[8]),buyBase:num(r[9]),buyQuote:num(r[10])};
    if(Object.values(c).some(v=>v===null)||c.open<=0||c.close<=0||c.high<c.low||c.volume<0||c.quoteVolume<0||c.trades<0)return null;
    return c.closeTime<END&&c.closeTime<c.openTime+intervalMs?c:null;
  }).filter(Boolean).sort((a,b)=>a.openTime-b.openTime).filter((c,i,a)=>!i||c.openTime>a[i-1].openTime);
}
function baseIsRisky(base){return !isDirectionalResearchBaseAsset(base)||isTokenizedSecurityCandidateSymbol(String(base)+'USDT');}
function makeTickerMap(rows){return new Map((rows||[]).filter(x=>x&&x.symbol).map(x=>[x.symbol,{qv:num(x.quoteVolume)||0,trades:num(x.count)||0,day:num(x.priceChangePercent)}]));}
function monthly(daily){
  const completed=klines(daily,DAY);
  const a=completed.slice(-(DAYS+1));
  if(a.length<DAYS+1)return null;
  const first=a[0],last=a.at(-1);
  return {returnPct:pct(last.close,first.close),start:first.openTime,end:last.closeTime,open:first.close,close:last.close,
    count:a.length,dailyCandlesAvailable:completed.length,elapsedDays:(last.closeTime-first.closeTime)/DAY};
}
function pickCohorts(coins){
  if(REQUESTED_SYMBOLS.size){
    // User-provided gainers are positive event candidates, not verified labels.
    // Include them below the normal volume floor for forensic review only.
    const candidates=coins.filter(x=>REQUESTED_SYMBOLS.has(x.symbol));
    const candidateSet=new Set(candidates.map(x=>x.symbol));
    const candidateVolumes=candidates.map(x=>Number(x.quoteVolume24h)).filter(x=>Number.isFinite(x)&&x>0);
    const target=med(candidateVolumes)||MIN_QV;
    const controls=selectIndependentResearchControls(coins,{
      excludedSymbols:candidateSet,targetQuoteVolume:target,minQuoteVolume:MIN_QV,
      minDailyHistoryCandles:INDEPENDENT_RESEARCH_CONTROL_POLICY.min_daily_history_candles,
      maxControls:INDEPENDENT_RESEARCH_CONTROL_POLICY.max_controls,
      seed:CONTROL_ANCHOR_SEED
    });
    return {USER_SCREENSHOT_CANDIDATE:candidates,CONTROL:controls};
  }
  const sorted=coins.filter(x=>Number.isFinite(x.monthlyReturnPct)&&x.quoteVolume24h>=MIN_QV).sort((a,b)=>b.monthlyReturnPct-a.monthlyReturnPct);
  // Deep-study every currently eligible pair in the strong (>=20%) and medium
  // (+5% to <20%) rolling 30-day cohorts, rather than only a small top-N shortlist.
  const strong=sorted.filter(x=>x.monthlyReturnPct>=20);
  const s=new Set(strong.map(x=>x.symbol));
  const mid=sorted.filter(x=>!s.has(x.symbol)&&x.monthlyReturnPct>=5&&x.monthlyReturnPct<20);
  const p=new Set([...s,...mid.map(x=>x.symbol)]);
  const target=med([...strong,...mid].map(x=>x.quoteVolume24h))||1000000;
  const control=sorted.filter(x=>!p.has(x.symbol)&&x.monthlyReturnPct>=-5&&x.monthlyReturnPct<=5)
    .sort((a,b)=>Math.abs(Math.log10(Math.max(1,a.quoteVolume24h))-Math.log10(target))-Math.abs(Math.log10(Math.max(1,b.quoteVolume24h))-Math.log10(target))).slice(0,8);
  return {STRONG:strong,MEDIUM:mid,CONTROL:control};
}
function findAnchor(hourlyRaw){
  const a=klines(hourlyRaw,HOUR), lb=24;let best={score:-Infinity,index:Math.min(lb,a.length-1)};
  for(let i=lb;i<a.length-lb;i++){
    const past=a.slice(i-lb,i),prev=a.slice(Math.max(0,i-12),i),low=Math.min(...past.map(c=>c.low)),high=Math.max(...prev.map(c=>c.high));
    const rise=pct(a[i].close,low),nextHigh=Math.max(...a.slice(i,i+lb).map(c=>c.high)),follow=pct(nextHigh,a[i].close);
    if((rise??-Infinity)>best.score)best={score:rise,index:i,rise,follow,low,high};
    if(a[i].close>high*1.001&&rise>=4&&follow>=8)
      return {rows:a,index:i,at:a[i].closeTime+1,marker:'FIRST_4PCT_RANGE_BREAK_WITH_8PCT_24H_FOLLOW_THROUGH',rise,follow};
  }
  const i=Math.max(0,Math.min(a.length-1,best.index)),c=a[i];
  return {rows:a,index:i,at:c?c.closeTime+1:END,marker:'FALLBACK_MAX_24H_RANGE_EXPANSION_NO_CONFIRMED_CONTINUATION',rise:best.rise??null,follow:best.follow??null};
}
function loc(c){const r=c.high-c.low;return r>0?(c.close-c.low)/r:null;}
function rangePct(c){return c.open>0?(c.high-c.low)/c.open*100:null;}
function taker(c){return c.quoteVolume>0?c.buyQuote/c.quoteVolume:null;}
function ratio(a,b){return Number.isFinite(a)&&Number.isFinite(b)&&b>0?a/b:null;}
function summarizeWindow(rows,baseline,at){
  const a=rows.filter(c=>c.openTime<at&&c.closeTime<at),b=baseline.filter(c=>c.closeTime<at);
  if(!a.length||!b.length)return {bars:a.length,complete:false};
  const bq=med(b.map(c=>c.quoteVolume)),bt=med(b.map(c=>c.trades)),br=med(b.map(rangePct).filter(Number.isFinite));
  const q=a.reduce((s,c)=>s+c.quoteVolume,0),buy=a.reduce((s,c)=>s+c.buyQuote,0);
  const ranges=a.map(rangePct).filter(Number.isFinite),locs=a.map(loc).filter(Number.isFinite);
  return {bars:a.length,volume_median_ratio:rnd(ratio(med(a.map(c=>c.quoteVolume)),bq)),trades_median_ratio:rnd(ratio(med(a.map(c=>c.trades)),bt)),
    taker_buy_share:rnd(q>0?buy/q:null,4),mean_close_location:rnd(avg(locs)),green_candle_pct:rnd(100*a.filter(c=>c.close>c.open).length/a.length,2),
    range_vs_baseline:rnd(ratio(med(ranges),br)),phase_return_pct:rnd(pct(a.at(-1).close,a[0].open))};
}
function forensics(raw,at,symbol,hourlyRows=[],fourHourRows=[]){
  const a=klines(raw,M5),base=a.filter(c=>c.openTime>=at-48*HOUR&&c.closeTime<at-24*HOUR),wins={};
  // Match the live Radar 8 transition lane: last 12 closed 5m bars vs preceding 36.
  const beforeAnchor=a.filter(c=>c.openTime<at&&c.closeTime<at);
  const transitionRows=beforeAnchor.slice(-12),transitionBaselineRows=beforeAnchor.slice(-48,-12);
  const transitionRatio=(rows,field)=>rows.length?ratio(med(rows.map(c=>c[field])),med(transitionBaselineRows.map(c=>c[field]))):null;
  const transitionBuyShare=rows=>rows.length&&rows.every(c=>c.quoteVolume>0)
    ?rows.reduce((sum,c)=>sum+c.buyQuote,0)/rows.reduce((sum,c)=>sum+c.quoteVolume,0):null;
  const currentBuyShare=transitionBuyShare(transitionRows),priorBuyShare=transitionBuyShare(transitionBaselineRows);
  const transitionCloseLocations=transitionRows.map(loc).filter(Number.isFinite);
  const priorBaseRange=transitionBaselineRows.length
    ?(Math.max(...transitionBaselineRows.map(c=>c.high))-Math.min(...transitionBaselineRows.map(c=>c.low)))/
      Math.max(1e-12,avg(transitionBaselineRows.map(c=>c.close)))*100:null;
  const transitionSnapshot={
    current_closed_5m_bars:transitionRows.length,prior_closed_5m_bars:transitionBaselineRows.length,
    volume_median_ratio:rnd(transitionRatio(transitionRows,'quoteVolume')),
    trades_median_ratio:rnd(transitionRatio(transitionRows,'trades')),
    taker_buy_share:rnd(currentBuyShare,4),prior_taker_buy_share:rnd(priorBuyShare,4),
    taker_buy_share_delta:rnd(currentBuyShare!==null&&priorBuyShare!==null?currentBuyShare-priorBuyShare:null,4),
    mean_close_location:rnd(avg(transitionCloseLocations),4),
    return_1h_pct:rnd(transitionRows.length&&transitionRows[0].open>0?pct(transitionRows.at(-1).close,transitionRows[0].open):null,4),
    prior_base_range_pct:rnd(priorBaseRange,4),
    closed_candle_only:true
  };
  const referenceQuote=med(base.map(c=>c.quoteVolume));
  const referenceTrades=med(base.map(c=>c.trades));
  // Preserve actual closed 5m bars around the event for candle-by-candle audit.
  const candleTimeline=a.filter(c=>c.openTime>=at-24*HOUR&&c.openTime<at+24*HOUR).map(c=>({
    time:time(c.openTime),
    phase:c.openTime<at?'PRE_MARKER':'POST_MARKER',
    minutes_from_marker:Math.round((c.openTime-at)/60000),
    open:c.open,high:c.high,low:c.low,close:c.close,
    candle_return_pct:rnd(pct(c.close,c.open)),
    quote_volume_usdt:rnd(c.quoteVolume,2),
    quote_volume_vs_pre_move_baseline:rnd(ratio(c.quoteVolume,referenceQuote)),
    trade_count:c.trades,
    trades_vs_pre_move_baseline:rnd(ratio(c.trades,referenceTrades)),
    taker_buy_quote_share:rnd(taker(c),4),
    close_location:rnd(loc(c),3)
  }));
  for(const [name,dur] of [['pre_24h',24*HOUR],['pre_12h',12*HOUR],['pre_6h',6*HOUR],['pre_3h',3*HOUR],['pre_1h',HOUR],['pre_30m',30*60*1000]])
    wins[name]=summarizeWindow(a.filter(c=>c.openTime>=at-dur&&c.closeTime<at),base,at);
  const bar=a.find(c=>c.openTime>=at)||null,pre=a.filter(c=>c.openTime>=at-DAY&&c.closeTime<at),p4=a.filter(c=>c.openTime>=at&&c.closeTime<=at+4*HOUR),p24=a.filter(c=>c.openTime>=at&&c.closeTime<=at+DAY);
  const start=bar?.open??a.find(c=>c.closeTime>=at)?.close??null;
  const next=(rows,field,fn)=>rows.length&&start>0?rnd(fn(rows.map(c=>c[field]))/start-1)*100:null;
  const baseQuote=med(base.map(c=>c.quoteVolume)),baseTrades=med(base.map(c=>c.trades));
  return {symbol,anchor_time:time(at),
    moving_average_audit:buildPreEventMovingAverageAudit({fiveMinuteCandles:a,hourlyCandles:hourlyRows,fourHourCandles:fourHourRows,eventAt:at,leadMinutes:[240,60,30,15,5]}),
    anchor_candle:bar?{open:bar.open,high:bar.high,low:bar.low,close:bar.close,return_pct:rnd(pct(bar.close,bar.open)),
      volume_vs_baseline:rnd(ratio(bar.quoteVolume,baseQuote)),trades_vs_baseline:rnd(ratio(bar.trades,baseTrades)),taker_buy_share:rnd(taker(bar),4),close_location:rnd(loc(bar)),range_pct:rnd(rangePct(bar),4)}:null,
    baseline_24h:{bars:base.length,median_quote_volume_5m:rnd(baseQuote),median_trades_5m:rnd(baseTrades),median_range_pct:rnd(med(base.map(rangePct).filter(Number.isFinite)),4),
      taker_buy_share:rnd(base.reduce((s,c)=>s+c.buyQuote,0)/Math.max(1,base.reduce((s,c)=>s+c.quoteVolume,0)),4),
      preceding_low:rnd(pre.length?Math.min(...pre.map(c=>c.low)):null,10),preceding_high:rnd(pre.length?Math.max(...pre.map(c=>c.high)):null,10),
      higher_lows_last_12:pre.slice(-12).slice(1).filter((c,i)=>c.low>pre.slice(-12)[i].low).length},
    transition_snapshot:transitionSnapshot,
    windows:wins,outcomes:{next_4h_mfe_pct:start>0&&p4.length?rnd((Math.max(...p4.map(c=>c.high))/start-1)*100):null,
      next_4h_mae_pct:start>0&&p4.length?rnd((Math.min(...p4.map(c=>c.low))/start-1)*100):null,
      next_24h_mfe_pct:start>0&&p24.length?rnd((Math.max(...p24.map(c=>c.high))/start-1)*100):null,
      next_24h_mae_pct:start>0&&p24.length?rnd((Math.min(...p24.map(c=>c.low))/start-1)*100):null,
      complete_4h:p4.length>=48,complete_24h:p24.length>=288},
    candle_timeline:candleTimeline,
    quality:{closed_5m_candles:a.length,baseline_complete:base.length>=288,full_24h_phase:wins.pre_24h?.bars===288,
      candle_timeline_rows:candleTimeline.length,orderbook_depth:'NOT_AVAILABLE_FROM_STANDARD_KLINES'}};
}
function aggregate(cases,cohort){
  const a=cases.filter(c=>c.cohort===cohort&&c.forensics),out={cohort,cases:a.length,phases:{},transition:{},outcomes:{}};
  for(const phase of ['pre_24h','pre_12h','pre_6h','pre_3h','pre_1h','pre_30m']){
    out.phases[phase]={};
    for(const key of ['volume_median_ratio','trades_median_ratio','taker_buy_share','mean_close_location','green_candle_pct','range_vs_baseline','phase_return_pct'])
      out.phases[phase][key]=rnd(med(a.map(c=>c.forensics.windows[phase]?.[key]).filter(Number.isFinite)),4);
  }
  for(const key of ['volume_median_ratio','trades_median_ratio','taker_buy_share','prior_taker_buy_share','taker_buy_share_delta','mean_close_location','return_1h_pct','prior_base_range_pct'])
    out.transition[key]=rnd(med(a.map(c=>c.forensics.transition_snapshot?.[key]).filter(Number.isFinite)),4);
  for(const key of ['next_4h_mfe_pct','next_4h_mae_pct','next_24h_mfe_pct','next_24h_mae_pct'])
    out.outcomes[key]=rnd(med(a.map(c=>c.forensics.outcomes[key]).filter(Number.isFinite)));
  out.moving_average_audit={};
  for(const lead of [240,60,30,15,5]){
    out.moving_average_audit[String(lead)]={};
    for(const timeframe of ['5m','1h','4h']){
      const frames=a.map(c=>c.forensics.moving_average_audit?.snapshots?.find(x=>x.lead_minutes===lead)?.timeframes?.[timeframe]).filter(Boolean);
      const ready=frames.filter(frame=>frame.ready);
      const summary={ready_cases:ready.length,available_cases:frames.length,bullish_sma_stack_pct:null,periods:{}};
      summary.bullish_sma_stack_pct=ready.length?rnd(100*ready.filter(frame=>frame.bullish_sma_7_25_99_stack===true).length/ready.length,2):null;
      for(const period of [7,25,99]){
        const key='ma'+period,valid=ready.filter(frame=>frame.periods?.[key]?.ready===true);
        summary.periods[key]={ready_cases:valid.length,price_above_pct:valid.length?
          rnd(100*valid.filter(frame=>frame.periods[key].price_above===true).length/valid.length,2):null,
          median_distance_pct:med(valid.map(frame=>frame.periods[key].distance_pct).filter(Number.isFinite))};
      }
      out.moving_average_audit[String(lead)][timeframe]=summary;
    }
  }
  return out;
}
function markdown(report){
  const lines=['# RadarX Build 224 — rolling 30-day Spot move forensics','',
    '- Window: '+report.window.start_utc+' → '+report.window.end_utc,
    '- Eligible pairs above the existing '+MIN_QV.toLocaleString('en-US')+' USDT 24h quote-volume floor: '+report.universe.eligible_symbols,
    '- Deep cases in selected research cohorts: '+report.cases.filter(c=>c.forensics).length+'; failures: '+report.cases.filter(c=>c.error).length,
    '- Data: closed Binance Spot daily, hourly and 5m klines. No account endpoints, keys, fabricated candles or unfinished candles.',
    '- Kline taker-buy ratio is an aggressor-flow proxy. Historical order-book depth/imbalance cannot be reconstructed from the standard kline endpoint.',
    '- Moving-average audit computes SMA(7/25/99) on completed 5m/1h/4h candles before each ex-post event marker; the source PDF does not specify MA type or chart timeframe for most rows, so these values are research proxies, not a literal recreation of every screenshot.',
    '- Anchor is an ex-post event alignment only; it is not a model alert or proof of predictiveness. Only outcomes observed after the anchor are reported.','',
    '## Cohort comparison','','| Cohort | Cases | Pre-6h volume ratio | Pre-6h trade ratio | Pre-6h taker-buy share | Median next-24h MFE | Median next-24h MAE |','|---|---:|---:|---:|---:|---:|---:|'];
  for(const c of report.cohort_summary)lines.push('| '+c.cohort+' | '+c.cases+' | '+(c.phases.pre_6h.volume_median_ratio??'n/a')+' | '+(c.phases.pre_6h.trades_median_ratio??'n/a')+' | '+(c.phases.pre_6h.taker_buy_share??'n/a')+' | '+(c.outcomes.next_24h_mfe_pct??'n/a')+'% | '+(c.outcomes.next_24h_mae_pct??'n/a')+'% |');
  lines.push('','## Cases','','| Cohort | Pair | 30d return | 24h USDT volume | Anchor UTC | Marker | Pre-3h volume | Pre-3h trades | Pre-3h buy share | Next 24h MFE | Next 24h MAE |','|---|---|---:|---:|---|---|---:|---:|---:|---:|---:|');
  for(const c of report.cases){
    if(!c.forensics){lines.push('| '+c.cohort+' | '+c.symbol+' | '+fmt(c.monthlyReturnPct)+' | '+Math.round(c.quoteVolume24h||0)+' | n/a | FAILED | n/a | n/a | n/a | n/a | n/a |');continue;}
    const w=c.forensics.windows.pre_3h,o=c.forensics.outcomes;
    lines.push('| '+c.cohort+' | '+c.symbol+' | '+fmt(c.monthlyReturnPct)+' | '+Math.round(c.quoteVolume24h||0)+' | '+c.forensics.anchor_time+' | '+c.anchorMarker+' | '+(w.volume_median_ratio??'n/a')+' | '+(w.trades_median_ratio??'n/a')+' | '+(w.taker_buy_share??'n/a')+' | '+(o.next_24h_mfe_pct??'n/a')+'% | '+(o.next_24h_mae_pct??'n/a')+'% |');
  }
  lines.push('','## Closed-candle SMA alignment before the event marker','','| Cohort | Lead minutes | Timeframe | Ready cases | SMA7 above % | SMA25 above % | SMA99 above % | Bullish SMA stack % |','|---|---:|---|---:|---:|---:|---:|---:|');
  for(const c of report.cohort_summary)for(const lead of ['240','60','30','15','5'])for(const timeframe of ['5m','1h','4h']){
    const ma=c.moving_average_audit?.[lead]?.[timeframe];
    if(!ma)continue;
    lines.push('| '+c.cohort+' | '+lead+' | '+timeframe+' | '+ma.ready_cases+' | '+(ma.periods.ma7.price_above_pct??'n/a')+' | '+(ma.periods.ma25.price_above_pct??'n/a')+' | '+(ma.periods.ma99.price_above_pct??'n/a')+' | '+(ma.bullish_sma_stack_pct??'n/a')+' |');
  }
  lines.push('','## Exploratory multi-timeframe MA reclaim pattern','','Pattern: 5m close > SMA7 and SMA25 while 1h and 4h closes remain below SMA99. This is a small-sample feature audit, not a detector gate.','','| Lead minutes | Ready cases | True positive | False positive | False negative | True negative | Event precision % | Event recall % | Negative specificity % |','|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for(const lead of ['240','60','30','15','5']){
    const a=report.moving_average_pattern_audit?.leads?.[lead]?.all_cases;
    if(!a)continue;
    lines.push('| '+lead+' | '+a.cases+' | '+a.true_positive_cases+' | '+a.false_positive_cases+' | '+a.false_negative_cases+' | '+a.true_negative_cases+' | '+(a.event_precision_pct??'n/a')+' | '+(a.positive_event_recall_pct??'n/a')+' | '+(a.negative_case_specificity_pct??'n/a')+' |');
  }
  lines.push('','## Timeline feature summary','','| Cohort | Window before anchor | Volume ratio | Trade ratio | Taker-buy share | Close-location | Green candles % | Range ratio | Return % |','|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for(const c of report.cohort_summary)for(const p of ['pre_24h','pre_12h','pre_6h','pre_3h','pre_1h','pre_30m']){
    const f=c.phases[p];lines.push('| '+c.cohort+' | '+p+' | '+(f.volume_median_ratio??'n/a')+' | '+(f.trades_median_ratio??'n/a')+' | '+(f.taker_buy_share??'n/a')+' | '+(f.mean_close_location??'n/a')+' | '+(f.green_candle_pct??'n/a')+' | '+(f.range_vs_baseline??'n/a')+' | '+(f.phase_return_pct??'n/a')+' |');
  }
  lines.push('','## Live-feature-aligned last-hour transition (last 12 closed 5m candles vs prior 36)','','| Cohort | Cases | Volume median ratio | Trade median ratio | Current buy share | Prior buy share | Buy-share delta | Mean close location | 1h return % | Prior base range % |','|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for(const c of report.cohort_summary){const t=c.transition;lines.push('| '+c.cohort+' | '+c.cases+' | '+(t.volume_median_ratio??'n/a')+' | '+(t.trades_median_ratio??'n/a')+' | '+(t.taker_buy_share??'n/a')+' | '+(t.prior_taker_buy_share??'n/a')+' | '+(t.taker_buy_share_delta??'n/a')+' | '+(t.mean_close_location??'n/a')+' | '+(t.return_1h_pct??'n/a')+' | '+(t.prior_base_range_pct??'n/a')+' |');}
  lines.push('','## Top gainers within the eligible universe','','| Pair | 30d return | 24h quote volume | trades in 24h |','|---|---:|---:|---:|');
  for(const x of report.top_20)lines.push('| '+x.symbol+' | '+fmt(x.return_pct)+' | '+Math.round(x.quote_volume_24h)+' | '+x.trades_24h+' |');
  lines.push('','## Screenshot-to-candle time alignment','','The source PDF has no capture timestamps. Candidate screenshots were compared with rolling 24h windows made from closed 5m Binance candles. Matches remain timestamp hypotheses only.','','| Source row | Pair | Status | Best UTC close | Score | Price error % | Change error pp | High error % | Low error % | Base volume ratio | Quote volume ratio |','|---:|---|---|---|---:|---:|---:|---:|---:|---:|---:|');
  for(const match of report.screenshot_capture_matches||[]){
    const best=match.best_match||match.best_ranked_match||match.top_matches?.[0]||{};const errors=best.errors||{};
    lines.push('| '+(match.source_row??'n/a')+' | '+(match.symbol||'n/a')+' | '+match.status+' | '+(best.close_at?time(best.close_at):'n/a')+' | '+(best.score??'n/a')+' | '+(errors.price_pct??'n/a')+' | '+(errors.change_percentage_points??'n/a')+' | '+(errors.high_pct??'n/a')+' | '+(errors.low_pct??'n/a')+' | '+(errors.base_volume_ratio??'n/a')+' | '+(errors.quote_volume_ratio??'n/a')+' |');
  }
  lines.push('','## Guardrails','','- The selected strong/mid cohorts and control group are not a full unbiased backtest; cohort selection uses the completed 30-day return window.',
    '- Do not reduce anti-chase or data-quality protections just because a coin later advanced.',
    '- Evidence for an improvement requires an increase in alerts before a move on strong and medium cases, alongside bounded false positives on controls and full matured closed-candle outcomes.',
    '- Screenshot capture timestamps are absent. A 5m closed-candle match search uses screenshot price, change, high, low, base volume and USDT quote volume; any returned timestamp remains a hypothesis until independently verified.',
    '- Screenshot matches are metadata only and are not event labels, neural features or training examples.',
    '- The MA reclaim comparison is exploratory, selected on a small cohort, and must be independently validated before it changes RadarX or becomes a neural feature.',
    '- No actual signal precision/recall claim is possible unless the full historical detector state and signal-stage/rejection path can be replayed at each historical timestamp.','');
  return lines.join('\n');
}
async function main(){
  const start=END-DAYS*DAY;
  const sourceManifest=SOURCE_MANIFEST_PATH?JSON.parse(await fs.readFile(SOURCE_MANIFEST_PATH,'utf8')):null;
  const sourceCaptures=Array.isArray(sourceManifest?.captures)?sourceManifest.captures:[];
  const sourceCapturesBySymbol=new Map();
  for(const row of sourceCaptures){const symbol=String(row?.pair||'').trim().toUpperCase();if(!/^[A-Z0-9]{2,16}USDT$/.test(symbol))continue;if(!sourceCapturesBySymbol.has(symbol))sourceCapturesBySymbol.set(symbol,[]);sourceCapturesBySymbol.get(symbol).push(row);}
  console.log('[FORENSICS] UTC window '+time(start)+' to '+time(END)+'; closed candles only.');
  const [info,tickerRows]=await Promise.all([getJson('/api/v3/exchangeInfo'),getJson('/api/v3/ticker/24hr')]);
  const tm=new Map((tickerRows||[]).map(r=>[r.symbol,{qv:num(r.quoteVolume)||0,trades:num(r.count)||0,day:num(r.priceChangePercent)}]));
  for(const symbol of REQUESTED_SYMBOLS)if(!tm.has(symbol))tm.set(symbol,{qv:0,trades:0,day:null});
  const currentSpotSymbols=(info.symbols||[]).filter(s=>s.quoteAsset==='USDT'&&s.status==='TRADING'&&s.isSpotTradingAllowed===true&&!baseIsRisky(s.baseAsset));
  const listedSpotSet=new Set(currentSpotSymbols.map(s=>s.symbol));
  const requestedNotCurrentlyListed=[...REQUESTED_SYMBOLS].filter(symbol=>!listedSpotSet.has(symbol));
  const symbols=currentSpotSymbols.filter(s=>tm.has(s.symbol)&&
      (tm.get(s.symbol).trades>0&&tm.get(s.symbol).qv>=MIN_QV||REQUESTED_SYMBOLS.has(s.symbol)));
  for(const symbol of requestedNotCurrentlyListed){
    symbols.push({symbol,baseAsset:symbol.slice(0,-4),quoteAsset:'USDT',
      status:'HISTORICAL_ONLY_NOT_CURRENTLY_LISTED',isSpotTradingAllowed:false});
  }
  console.log('[FORENSICS] Eligible symbols '+symbols.filter(s=>tm.get(s.symbol).qv>=MIN_QV).length+
    '; explicit historical candidates '+REQUESTED_SYMBOLS.size+
    '; candidates not in current exchangeInfo '+requestedNotCurrentlyListed.length+
    '. Downloading closed daily candles (concurrency 5).');
  const daily=await mapLimit(symbols,5,async s=>{
    const raw=await getJson('/api/v3/klines',{symbol:s.symbol,interval:'1d',limit:DAYS+45}),d=monthly(raw);
    const t=tm.get(s.symbol)??{qv:0,trades:0,day:null};
    if(!d){
      if(!REQUESTED_SYMBOLS.has(s.symbol))return {symbol:s.symbol,error:'INSUFFICIENT_CLOSED_DAILY_HISTORY'};
      return {symbol:s.symbol,baseAsset:s.baseAsset,quoteVolume24h:t.qv,trades24h:t.trades,change24hPct:t.day,
        monthlyReturnPct:null,monthStart:null,monthEnd:null,dailyCandles:Array.isArray(raw)?raw.length:0,
        dailyCandlesAvailable:Array.isArray(raw)?raw.length:0,elapsedDays:null,partial_daily_history:true};
    }
    return {symbol:s.symbol,baseAsset:s.baseAsset,quoteVolume24h:t.qv,trades24h:t.trades,change24hPct:t.day,
      monthlyReturnPct:d.returnPct,monthStart:d.start,monthEnd:d.end,dailyCandles:d.count,dailyCandlesAvailable:d.dailyCandlesAvailable,elapsedDays:d.elapsedDays,
      partial_daily_history:false};
  });
  const coins=daily.filter(x=>x&&!x.error&&
    (Number.isFinite(x.monthlyReturnPct)||REQUESTED_SYMBOLS.has(x.symbol)))
    .sort((a,b)=>{
      const left=Number.isFinite(a.monthlyReturnPct)?a.monthlyReturnPct:-Infinity;
      const right=Number.isFinite(b.monthlyReturnPct)?b.monthlyReturnPct:-Infinity;
      return right-left;
    });
  const sets=pickCohorts(coins), selected=[];
  for(const cohort of Object.keys(sets))for(const coin of sets[cohort])selected.push({...coin,cohort});
  console.log('[FORENSICS] completed daily histories '+coins.length+'; selected '+JSON.stringify(Object.fromEntries(Object.keys(sets).map(key=>[key,sets[key].length])))+'.');
  const screenshotMatchStart=END-SCREENSHOT_MATCH_DAYS*DAY;
  const screenshotMatchSymbols=[...REQUESTED_SYMBOLS];
  const screenshotHistoryRows=await mapLimit(screenshotMatchSymbols,3,async symbol=>
    fetchClosedKlineHistory(symbol,screenshotMatchStart,END-1));
  const screenshotHistoryBySymbol=new Map(screenshotMatchSymbols.map((symbol,index)=>[symbol,screenshotHistoryRows[index]]));
  const screenshotMatches=sourceCaptures.filter(row=>row.asset_class==='CRYPTO_SPOT_CANDIDATE'&&
    /^[A-Z0-9]{2,16}USDT$/.test(String(row.pair||''))).map(capture=>{
      const symbol=String(capture.pair).toUpperCase(),history=screenshotHistoryBySymbol.get(symbol);
      if(!history||history.error)return {source_row:capture.source_row,symbol,status:'HISTORY_FETCH_FAILED',error:history?.error||'NO_MATCH_HISTORY'};
      const match=matchUserScreenshotCapture(capture,history.candles,{topMatches:5,maxScore:2.5});
      return {...match,status:match.high_confidence_match?'HIGH_CONFIDENCE_MATCH':match.best_match?'MATCH':'NO_CONFIDENT_MATCH'};
    });
  const screenshotMatchSummary={
    source_capture_timestamp_known:Boolean(sourceManifest?.source_capture_timestamp),
    lookback_days:SCREENSHOT_MATCH_DAYS,window_start_utc:time(screenshotMatchStart),window_end_utc:time(END),
    source_crypto_capture_rows:screenshotMatches.length,
    history_symbols_attempted:screenshotHistoryRows.length,
    history_symbols_complete:screenshotHistoryRows.filter(row=>row?.complete===true).length,
    history_failures:screenshotHistoryRows.filter(row=>row?.error).map(row=>({symbol:row.symbol,error:row.error})),
    high_confidence_matches:screenshotMatches.filter(row=>row.status==='HIGH_CONFIDENCE_MATCH').length,
    matches_within_tolerance:screenshotMatches.filter(row=>row.status==='MATCH'||row.status==='HIGH_CONFIDENCE_MATCH').length,
    no_confident_match:screenshotMatches.filter(row=>row.status==='NO_CONFIDENT_MATCH').length,
    history_fetch_failed:screenshotMatches.filter(row=>row.status==='HISTORY_FETCH_FAILED').length,
    policy:SCREENSHOT_MATCH_POLICY,
    note:'A matched close time is a hypothesis only. It is not a verified screenshot timestamp, event label, or training row.'
  };
  console.log('[SCREENSHOT_MATCH] '+JSON.stringify({lookback_days:SCREENSHOT_MATCH_DAYS,rows:screenshotMatches.length,
    high_confidence_matches:screenshotMatchSummary.high_confidence_matches,
    matches_within_tolerance:screenshotMatchSummary.matches_within_tolerance,
    history_failures:screenshotMatchSummary.history_fetch_failed}));
  const rawCases=await mapLimit(selected,3,async coin=>{
    const hourly=await getJson('/api/v3/klines',{symbol:coin.symbol,interval:'1h',startTime:start-DAY,endTime:END,limit:800});
    const hourlyRows=klines(hourly,HOUR);
    // Both screenshot-selected symbols and matched controls use the same outcome-blind
    // timestamp sampler. Screenshot membership identifies a symbol cohort only; it is
    // never used to declare a positive event or to choose an anchor around a price move.
    const anchors=selectDeterministicRandomControlAnchors(hourlyRows,{
      symbol:coin.symbol,seed:CONTROL_ANCHOR_SEED,lookbackBars:24,forwardBars:24,
      maxAnchors:INDEPENDENT_RESEARCH_CONTROL_POLICY.random_time_anchors_per_symbol
    });
    if(!anchors.length)throw new Error('NO_VALID_RANDOM_TIME_HOURLY_ANCHORS:'+coin.symbol);
    const result=[];
    for(const anchor of anchors){
      if(!Number.isFinite(Number(anchor.at)))throw new Error(anchor.error||'NO_VALID_CLOSED_HOURLY_ANCHOR');
      const [five,hourlyWarmup,fourHourWarmup]=await Promise.all([
        getJson('/api/v3/klines',{symbol:coin.symbol,interval:'5m',startTime:Math.max(start-2*DAY,anchor.at-48*HOUR),endTime:Math.min(END,anchor.at+DAY+M5),limit:1000}),
        getJson('/api/v3/klines',{symbol:coin.symbol,interval:'1h',startTime:anchor.at-130*HOUR,endTime:anchor.at-1,limit:140}),
        getJson('/api/v3/klines',{symbol:coin.symbol,interval:'4h',startTime:anchor.at-120*4*HOUR,endTime:anchor.at-1,limit:125})
      ]);
      const hourlyMA=klines(hourlyWarmup,HOUR),fourHourMA=klines(fourHourWarmup,4*HOUR);
      result.push({
        anchorMarker:anchor.marker,
        anchorSelectionType:anchor.anchorSelectionType||'EX_POST_FIRST_CONFIRMED_EVENT',
        anchorAt:Number(anchor.at),
        anchorDiagnostics:{rise_pct:rnd(anchor.rise),follow_through_pct:rnd(anchor.follow),...(anchor.diagnostics||{})},
        forensics:forensics(five,anchor.at,coin.symbol,hourlyMA,fourHourMA)
      });
    }
    return result;
  });
  const cases=selected.flatMap((coin,i)=>(rawCases[i]||[]).map((rawCase,anchorIndex)=>({
    symbol:coin.symbol,baseAsset:coin.baseAsset,cohort:coin.cohort,monthlyReturnPct:rnd(coin.monthlyReturnPct),
    quoteVolume24h:rnd(coin.quoteVolume24h,0),trades24h:coin.trades24h,monthStart:time(coin.monthStart),monthEnd:time(coin.monthEnd),
    source_screenshot_captures:sourceCapturesBySymbol.get(coin.symbol)||[],
    anchorMarker:rawCase?.anchorMarker||'FAILED',anchorSelectionType:rawCase?.anchorSelectionType||'UNKNOWN',
    anchorAt:rawCase?.anchorAt??null,anchor_ordinal:anchorIndex+1,control_anchor_ordinal:coin.cohort==='CONTROL'?anchorIndex+1:null,
    anchorDiagnostics:rawCase?.anchorDiagnostics||null,forensics:rawCase?.forensics||null,error:rawCase?.error||null
  })));
  const report={schema_version:'radarx.monthly-move-forensics.v1',build:'Build 224',generated_at_utc:time(Date.now()),
    window:{days:DAYS,start_utc:time(start),end_utc:time(END),closed_daily_return:'last 31 completed daily candles: 30 close-to-close days'},
    policy:{quote:'USDT',minimum_24h_quote_volume_usdt:MIN_QV,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',
      research_design:'screenshot-selected symbols and matched control symbols both use ten deterministic, non-overlapping random hourly windows selected without OHLC inputs; future 24h outcomes assign every event label; screenshot membership selects symbols only and never labels an event; control symbols are matched by quote volume and at least 45 closed daily bars, exclude tokenized securities, and are not filtered by monthly return; repeated windows are clustered by symbol',
      market_data:'BINANCE_SPOT_PUBLIC_READ_ONLY',historical_order_book_depth:'UNAVAILABLE_FROM_STANDARD_KLINES',taker_buy_ratio:'aggressor-flow proxy only',
      source_candidates_are_not_training_labels:true,below_floor_candidate_mode:REQUESTED_SYMBOLS.size>0,entry_eligible:false},
    source_manifest:sourceManifest?{schema_version:sourceManifest.schema_version,source_file:sourceManifest.source_file,
      source_capture_timestamp:sourceManifest.source_capture_timestamp,source_capture_timestamp_missing:!sourceManifest.source_capture_timestamp,
      source_capture_rows:sourceCaptures.length,tokenized_security_rows:sourceCaptures.filter(x=>x.asset_class==='TOKENIZED_SECURITY').length,
      unresolved_source_rows:sourceCaptures.filter(x=>x.asset_class==='UNRESOLVED').map(x=>x.source_row)}:null,
    universe:{active_usdt_spot_symbols:(info.symbols||[]).filter(s=>s.quoteAsset==='USDT'&&s.status==='TRADING').length,
      eligible_symbols:symbols.filter(s=>tm.get(s.symbol).qv>=MIN_QV).length,scanned_symbols:symbols.length,
      research_candidate_symbols_below_volume_floor:[...REQUESTED_SYMBOLS].filter(symbol=>tm.has(symbol)&&tm.get(symbol).qv<MIN_QV),
      completed_daily_histories:daily.filter(x=>x&&!x.error&&Number.isFinite(x.monthlyReturnPct)).length,
      candidate_partial_daily_histories:coins.filter(x=>REQUESTED_SYMBOLS.has(x.symbol)&&x.partial_daily_history===true).map(x=>x.symbol),
      requested_candidate_symbols:[...REQUESTED_SYMBOLS],
      requested_candidate_symbols_found:coins.filter(x=>REQUESTED_SYMBOLS.has(x.symbol)).map(x=>x.symbol),
      requested_candidate_symbols_missing:[...REQUESTED_SYMBOLS].filter(symbol=>!coins.some(x=>x.symbol===symbol)),
      requested_candidate_symbols_not_currently_listed:requestedNotCurrentlyListed,
      detailed_user_candidates:sets.USER_SCREENSHOT_CANDIDATE?.length||0,detailed_strong:sets.STRONG?.length||0,
      detailed_medium:sets.MEDIUM?.length||0,detailed_user_candidate_windows:cases.filter(x=>x.cohort==='USER_SCREENSHOT_CANDIDATE').length,
      detailed_control_symbols:sets.CONTROL?.length||0,
      detailed_control_windows:cases.filter(x=>x.cohort==='CONTROL').length,
      detailed_controls:cases.filter(x=>x.cohort==='CONTROL').length,
      control_anchor_count_per_symbol:INDEPENDENT_RESEARCH_CONTROL_POLICY.random_time_anchors_per_control_symbol||1,
      matched_control_policy:REQUESTED_SYMBOLS.size?INDEPENDENT_RESEARCH_CONTROL_POLICY:RESEARCH_CONTROL_POLICY,
      control_anchor_seed:CONTROL_ANCHOR_SEED,
      matched_controls_with_minimum_age:sets.CONTROL?.filter(x=>x.dailyCandlesAvailable>=(REQUESTED_SYMBOLS.size?INDEPENDENT_RESEARCH_CONTROL_POLICY.min_daily_history_candles:RESEARCH_CONTROL_POLICY.min_daily_history_candles)).length||0},
    acquisition:{binance_http_requests:requests,rate_limit_responses:rateLimitResponses,fallback_host_successes:fallbackSuccesses,
      daily_failures:daily.filter(x=>x&&x.error).slice(0,60).map(x=>({symbol:x.symbol,error:x.error})),
      case_errors:cases.filter(x=>x.error).map(x=>({symbol:x.symbol,cohort:x.cohort,error:x.error}))},
    top_20:coins.slice(0,20).map(x=>({symbol:x.symbol,return_pct:rnd(x.monthlyReturnPct,2),quote_volume_24h:x.quoteVolume24h,trades_24h:x.trades24h})),
    cohort_summary:Object.keys(sets).map(c=>aggregate(cases,c)),
    screenshot_time_alignment:screenshotMatchSummary,
    screenshot_capture_matches:screenshotMatches,
    moving_average_pattern_audit:buildPreEventMovingAveragePatternAudit(cases),
    source_alignment:{screenshot_capture_time_known:Boolean(sourceManifest?.source_capture_timestamp),
      control_selection_uses_realized_monthly_return:false,control_anchor_timestamp_price_independent:true,
      control_anchor_method:'DETERMINISTIC_HASHED_RANDOM_NON_OVERLAPPING_HOURLY_WINDOWS',
      all_symbol_cohorts_use_outcome_blind_random_anchors:true,
      random_time_anchor_windows_per_symbol:INDEPENDENT_RESEARCH_CONTROL_POLICY.random_time_anchors_per_symbol||1,
      control_anchor_windows_per_symbol:INDEPENDENT_RESEARCH_CONTROL_POLICY.random_time_anchors_per_control_symbol||1,
      repeated_control_windows_are_clustered_by_symbol:true,
      event_anchors_reconstructed_from:'rolling 30-day Binance Spot history independent of screenshot capture time',
      screenshot_price_and_24h_change_used_as_training_labels:false,matching_screenshot_to_historical_anchor_proven:false},cases};
  await fs.mkdir(path.dirname(path.resolve(JSON_OUT)),{recursive:true});
  await fs.mkdir(path.dirname(path.resolve(MD_OUT)),{recursive:true});
  await fs.writeFile(JSON_OUT,JSON.stringify(report,null,2));
  await fs.writeFile(MD_OUT,markdown(report));
  console.log('[FORENSICS] TOP20='+JSON.stringify(report.top_20));
  console.log('[FORENSICS] COHORTS='+JSON.stringify(report.cohort_summary));
  console.log('[FORENSICS] DEEP_CASES='+cases.filter(x=>x.forensics).length+' ERRORS='+cases.filter(x=>x.error).length);
  console.log('[FORENSICS] Markdown '+MD_OUT+'; JSON '+JSON_OUT);
}
main().catch(error=>{console.error('[FORENSICS_FATAL]',String(error&&error.stack||error));process.exitCode=1;});
