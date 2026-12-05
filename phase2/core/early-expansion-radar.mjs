import {buildSpotUniverse, normalizeTickerRow, buildHistoricalFollowThrough} from '../market/universe-scanner.mjs';
import {assessLiquidity, validateSeries, futureIssues} from './data-quality.mjs';
import {decorateRadarAlert} from './radar-alert-meta.mjs';
import {evaluateRadarNotificationGate, rememberRadarAlert} from './radar-notification-gate.mjs';
import {assessPreExpansionFingerprint,measureGradualParticipation} from './pre-expansion-fingerprint.mjs';
import {buildRadarRoleEvidence} from './radar-role-evidence.mjs';
import {assessQuietBaseActivityShock,isFastActivityShockCandidate,isFastEarlyWatchCandidate} from './activity-shock.mjs';
import {assessQuietBasePreExpansion,summarizeQuietBasePreExpansion} from './quiet-base-pre-expansion.mjs';
import {createPreExpansionSignalRecordQueue,updatePreExpansionMarkouts,maybeLogPreExpansionOutcomeReport,importHistoricalPreExpansionSignals,backfillHistoricalPreExpansionOutcomes} from './pre-expansion-outcome-tracker.mjs';
import {SCAN_JOURNEY_SCHEMA,INCOMPLETE,closedCandleSnapshot,incompleteHorizons,makeScanJourneyCycleId,normalizeMissing,scanJourneyOutcomesFromRecord,summarizeScanJourneyOutcomes,reconcileEligibilityQueueAge} from './scan-journey-ledger.mjs';
import {ScanSchedulerJournal, schedulerLaneReason} from './scan-scheduler.mjs';
import {MarketWideLightScan, isDirectionalCandidateSymbol} from './market-wide-light-scan.mjs';
import {buildUnifiedFeatureSnapshot} from './unified-feature-engine.mjs';
import {performance} from 'node:perf_hooks';
import {finiteNumberOr} from './finite-number.mjs';
import {DEFAULT_PUBLIC_SPOT_REST_URLS} from '../config.mjs';

const TRUSTED_BINANCE_SPOT_REST_ORIGINS = new Set(DEFAULT_PUBLIC_SPOT_REST_URLS.map(value => {
  try { return new URL(value).origin.toLowerCase(); } catch { return null; }
}).filter(Boolean));

function canonicalMicroMarketSource(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const label = raw.toUpperCase().replace(/\s+/g, '_');
  if (['BINANCE_PUBLIC_REST','BINANCE_PUBLIC_REST_CACHE','BINANCE_PUBLIC_WS','BINANCE_PUBLIC_WEBSOCKET','BINANCE_SPOT_PUBLIC_REST'].includes(label)) {
    return label;
  }
  // RestClient.klines() preserves the actual Binance REST base URL as its source.
  // Accept only exact HTTPS origins from the repository's official Spot endpoint
  // list; never trust arbitrary URLs, lookalike domains, or custom non-Binance feeds.
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        url.search || url.hash || !['','/'].includes(url.pathname)) return null;
    if (!TRUSTED_BINANCE_SPOT_REST_ORIGINS.has(url.origin.toLowerCase())) return null;
    return 'BINANCE_PUBLIC_REST';
  } catch {
    return null;
  }
}


function normalizeRadarTickerRow(row,quote){
  const normalized=normalizeTickerRow(row,quote);
  if(normalized)return normalized;
  if(!row||typeof row.symbol!=='string'||!/^[A-Z0-9]{5,30}$/i.test(row.symbol))return null;
  // Do not let absent Binance fields become valid zero measurements.
  const lastPrice=finiteNumberOr(row.lastPrice,null),quoteVolume=finiteNumberOr(row.quoteVolume,null),count=finiteNumberOr(row.count,null);
  if(lastPrice===null||lastPrice<=0||quoteVolume===null||quoteVolume<0||count===null||count<0)return null;
  const dailyChange=finiteNumberOr(row.priceChangePercent,null);
  const dailyKnown=dailyChange!==null;
  const high=finiteNumberOr(row.highPrice,null),low=finiteNumberOr(row.lowPrice,null);
  const tickerTime=['closeTime','eventTime','openTime'].map(key=>finiteNumberOr(row[key],null)).find(Number.isFinite)??null;
  return {
    symbol:String(row.symbol).toUpperCase(),quoteAsset:String(quote).toUpperCase(),
    lastPrice,quoteVolume24h:quoteVolume,tradeCount24h:count,
    priceChange24h:dailyKnown?dailyChange:null,
    highPrice24h:Number.isFinite(high)&&high>0?high:null,
    lowPrice24h:Number.isFinite(low)&&low>0?low:null,tickerTime
  };
}
const clamp=(v,lo=0,hi=100)=>Math.max(lo,Math.min(hi,Number.isFinite(Number(v))?Number(v):0));
const finite=(v,d=null)=>finiteNumberOr(v,d);
function hasFiniteNumber(v){return finiteNumberOr(v,null)!==null;}
function absolute24hMove(row){return hasFiniteNumber(row?.priceChange24h)?Math.abs(Number(row.priceChange24h)):null;}
const mean=a=>{const x=(Array.isArray(a)?a:[]).map(v=>finiteNumberOr(v,null)).filter(Number.isFinite);return x.length?x.reduce((s,v)=>s+v,0)/x.length:null;};
const median=a=>{const x=(Array.isArray(a)?a:[]).map(v=>finiteNumberOr(v,null)).filter(Number.isFinite).sort((p,q)=>p-q);if(!x.length)return null;const m=Math.floor(x.length/2);return x.length%2?x[m]:(x[m-1]+x[m])/2;};
const pct=(a,b)=>finiteNumberOr(a,null)!==null&&finiteNumberOr(b,null)!==null&&Number(b)!==0?(Number(a)/Number(b)-1)*100:null;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function withRetry(fn,{attempts=1,baseMs=150,maxBackoffMs=1500,sleepFn=sleep}={}){
  let last;
  for(let i=0;i<=attempts;i++){
    try{return await fn();}catch(e){
      last=e;
      if(i>=attempts)break;
      await sleepFn(Math.min(maxBackoffMs,baseMs*Math.pow(2,i)));
    }
  }
  throw last||new Error('RADAR8_RETRY_FAILED');
}
export function localAlertCooldown(lastAt,now,cooldownMs){
  const last=Number(lastAt);
  const current=Number(now);
  const cd=Math.max(0,Number(cooldownMs)||0);
  if(!Number.isFinite(last)||!Number.isFinite(current))return {allowed:true,remaining_ms:0};
  const elapsed=Math.max(0,current-last);
  return {allowed:elapsed>=cd,remaining_ms:Math.max(0,cd-elapsed)};
}

export function buildDirectionalDeepPendingQueue({
  eligible=[],deepThisCycle=new Set(),lastDeepAtBySymbol=new Map(),
  firstEligibleAtBySymbol=new Map(),priorDeepCycles=new Map(),
  fastScanAt=Date.now(),completedAt=Date.now(),cycle=0
}={}){
  const deepSet=new Set(Array.from(deepThisCycle||[],symbol=>String(symbol||'').trim().toUpperCase()).filter(Boolean));
  return (Array.isArray(eligible)?eligible:[])
    .filter(row=>{
      const symbol=String(row?.symbol||'').trim().toUpperCase();
      // Non-directional assets stay in full-market coverage, but do not count as
      // starving Deep candidates because the candidate selector intentionally excludes them.
      return Boolean(symbol)&&isDirectionalCandidateSymbol(symbol)&&!deepSet.has(symbol);
    })
    .map(row=>{
      const symbol=String(row.symbol).trim().toUpperCase();
      const lastDeepAt=Number(lastDeepAtBySymbol?.get?.(symbol)||0);
      const firstEligible=Number(firstEligibleAtBySymbol?.get?.(symbol)||fastScanAt);
      const waitFrom=lastDeepAt>0?lastDeepAt:firstEligible;
      const lastCycle=Number(priorDeepCycles?.get?.(symbol)||0);
      return {
        symbol,wait_from:waitFrom,wait_ms:Math.max(0,completedAt-waitFrom),
        wait_cycles:lastCycle>0?Math.max(0,cycle-lastCycle):cycle,
        last_deep_cycle:lastCycle||INCOMPLETE,never_deep_scanned:lastCycle<=0
      };
    })
    .sort((a,b)=>a.wait_from-b.wait_from||b.wait_ms-a.wait_ms||a.symbol.localeCompare(b.symbol));
}

export async function boundedMap(items,concurrency,worker){
  const a=Array.from(items||[]),out=Array(a.length);let next=0;
  const n=Math.max(1,Math.min(Number(concurrency)||1,a.length));
  const run=async()=>{while(true){const i=next++;if(i>=a.length)return;out[i]=await worker(a[i],i);}};
  await Promise.all(Array.from({length:n},run));
  return out;
}

export function emptyEarlyExpansionUniverse(config=EARLY_EXPANSION_RADAR_DEFAULTS,quote=config.quote){
  return {
    expected_total:0,received_total:0,missing_ticker_total:0,
    eligible_total:0,fast_scanned_total:0,scanned_total:0,
    deep_scanned_total:0,deep_eligible_total:0,deep_scanned_unique_total:0,
    deep_unscanned_eligible_total:0,deep_market_coverage_ratio:0,deep_scan_cycles_remaining_estimate:0,
    skipped_total:0,failed_total:0,
    coverage_ratio:0,deep_coverage_ratio:0,eligible_coverage_ratio:0,
    quote:String(quote||config.quote).toUpperCase(),
    scope:'ALL_ELIGIBLE_SPOT_USDT',
    eligibility_filter:{min_quote_volume_24h:Number(config.minQuoteVolume24h)}
  };
}

export function emptyEarlyExpansionSnapshot(config=EARLY_EXPANSION_RADAR_DEFAULTS,quote=config.quote,error=null){
  const q=String(quote||config.quote).trim().toUpperCase();
  return {
    schema_version:'RADAR8_V2',
    radar:'EARLY_EXPANSION_RADAR',
    radar_name:'Radar 8 — البرق',
    as_of:null,
    quote:q,
    universe:emptyEarlyExpansionUniverse(config,q),
    candidates:[],
    alerts_emitted_this_cycle:0,
    meta:{
      live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',
      source:[],closed_candles_only:true,
      fast_scan:'ALL_ELIGIBLE_TICKERS_EVERY_CYCLE',
      deep_scan:'TOP_FAST_ACCELERATION_PLUS_QUIET_RESERVE',
      universe_scope:'ALL_ELIGIBLE_SPOT_USDT',
      burst_priority_mode:'CLOSED_1M_5M_ACTIVITY_BURST',
      burst_priority_slots:Math.max(0,Math.trunc(Number(config.exceptionalRotationBypassSlots??5)))
    },
    error:error??null
  };
}

export function buildEarlyExpansionUniverseCoverage({
  expectedSymbols=[],
  receivedSymbols=[],
  eligibleTotal=0,
  fastScannedTotal=0,
  scannedTotal=0,
  deepScannedTotal=0,
  skippedTotal=0,
  failedTotal=0,
  failedSymbols=[],
  quote='USDT',
  minQuoteVolume24h=750000
}={}){
  const expected=new Set((expectedSymbols||[]).map(x=>String(x).toUpperCase()).filter(Boolean));
  const received=new Set((receivedSymbols||[]).map(x=>String(x).toUpperCase()).filter(x=>expected.has(x)));
  const expectedTotal=expected.size,receivedTotal=received.size;
  const missingTickerTotal=Math.max(0,expectedTotal-receivedTotal);
  return {
    expected_total:expectedTotal,
    received_total:receivedTotal,
    missing_ticker_total:missingTickerTotal,
    eligible_total:Math.max(0,Number(eligibleTotal)||0),
    fast_scanned_total:Math.max(0,Number(fastScannedTotal)||0),
    scanned_total:Math.max(0,Number(scannedTotal)||0),
    deep_scanned_total:Math.max(0,Number(deepScannedTotal)||0),
    deep_eligible_total:0,deep_scanned_unique_total:0,
    deep_unscanned_eligible_total:0,deep_market_coverage_ratio:0,
    deep_scan_cycles_remaining_estimate:0,
    skipped_total:Math.max(0,Number(skippedTotal)||0),
    failed_total:Math.max(0,Number(failedTotal)||0),
    coverage_ratio:expectedTotal>0?receivedTotal/expectedTotal:0,
    eligible_coverage_ratio:receivedTotal>0?Math.max(0,Number(eligibleTotal)||0)/receivedTotal:0,
    deep_coverage_ratio:Number(eligibleTotal)>0?Math.max(0,Number(deepScannedTotal)||0)/Number(eligibleTotal):0,
    quote:String(quote||'USDT').toUpperCase(),
    scope:'ALL_ELIGIBLE_SPOT_USDT',
    eligibility_filter:{min_quote_volume_24h:Number(minQuoteVolume24h)},
    failed_symbols:[...new Set((failedSymbols||[]).map(x=>String(x).toUpperCase()).filter(Boolean))]
  };
}

export function decideEarlyExpansionBand({
  gateValid,
  gateIssues=[],
  policyIssues=[],
  highRiskPump=false,
  extended=false,
  historicalReplay=false,
  earlyScore=null,
  breakoutBroken=false,
  r5_3=null,
  atrRatio=null,
  cfg=EARLY_EXPANSION_RADAR_DEFAULTS
}={}){
  const dataIssues=Array.isArray(gateIssues)?gateIssues:[];
  const policy=Array.isArray(policyIssues)?policyIssues:[];
  const score=Number.isFinite(Number(earlyScore))?Number(earlyScore):null;
  if(!gateValid||dataIssues.length>0)return 'DATA_INSUFFICIENT';
  if(policy.includes('LIQUIDITY_INSUFFICIENT')||policy.includes('WIDE_SPREAD'))return 'DATA_INSUFFICIENT';
  if(highRiskPump)return 'HIGH_RISK_PUMP';
  if(extended)return 'ALREADY_EXTENDED';
  if(!historicalReplay&&policy.includes('RECENT_FAKEOUT'))return 'WATCH_EARLY';
  if(score!=null&&score>=Number(cfg.breakoutDevelopingScore??82)&&(breakoutBroken||Number(r5_3||0)>=1.5||Number(atrRatio||0)>=1.2))return 'BREAKOUT_DEVELOPING';
  if(score!=null&&score>=Number(cfg.preExpansionScore??72))return 'PRE_EXPANSION';
  if(score!=null&&score>=Number(cfg.watchEarlyScore??60))return 'WATCH_EARLY';
  return 'NO_SIGNAL';
}

export const EARLY_EXPANSION_RADAR_DEFAULTS=Object.freeze({
  quote:'USDT',
  // Target a 20-second launch cadence; telemetry remains authoritative because REST
  // latency can still make an individual complete cycle exceed the target.
  pollMs:20000,
  // Hard deadline keeps a blocked REST/storage await from freezing Radar 8.
  scanTimeoutMs:90000,
  universeRefreshMs:15*60*1000,
  minQuoteVolume24h:750000,
  // A very small, capped Micro-only lane watches strong short-term bursts below
  // the regular daily-liquidity floor. It never relaxes entry/alert gates.
  lowLiquidityBurstBypassEnabled:true,
  lowLiquidityBurstMinQuoteVolumeRatio:0.000001,
  lowLiquidityBurstBypassMaxCandidates:4,
  // Relaxed thresholds create extra bounded WATCH-only observations; they never lower alert gates.
  fastEarlyWatchEnabled:true,
  fastEarlyWatchMinQuoteDeltaUsd:0,
  fastEarlyWatchMinTradeDelta:2,
  fastEarlyWatchMinPriceChangePct:-0.12,
  fastEarlyWatchMinAccelerationPct:-0.10,
  fastEarlyWatchMinVolumeRatio:1.8,
  fastEarlyWatchMinTradeRatio:1.25,
  fastEarlyWatchTradeLedMinVolumeRatio:1.2,
  fastEarlyWatchTradeLedMinTradeRatio:1.8,
  fastEarlyWatchFlatBaseMinVolumeRatio:1.5,
  fastEarlyWatchFlatBaseMinTradeRatio:1.4,
  fastEarlyWatchFlatBaseMaxAbsChangePct:0.12,
  fastEarlyWatchDeepMinScore:58,
  fastEarlyWatchDeepMinConfirmations:3,
  earlyFlowWatchEnabled:true,
  earlyFlowWatchMinScore:58,
  earlyFlowWatchMinConfirmations:3,
  earlyFlowWatchCooldownMs:10*60*1000,
  minLiquidityQuality:58,
  maxSpreadBps:22,
  minDataQuality:70,
  // Smaller fair-rotating batches increase opportunities per minute and limit tail latency.
  microScanCandidates:18,
  rotationReserve:5,
  deepCandidates:18,
  quietReserve:4,
  microConcurrency:6,
  deepConcurrency:4,
  oneMinuteKlines:120,
  fiveMinuteKlines:60,
  fifteenMinuteKlines:160,
  oneHourKlines:260,
  fourHourKlines:220,
  freshness1mMs:3*60*1000,
  freshness5mMs:8*60*1000,
  freshness15mMs:20*60*1000,
  freshness1hMs:75*60*1000,
  freshness4hMs:5*60*60*1000,
  maxEarly24hMovePct:12,
  maxQuiet24hMovePct:8,
  quietMinParticipationRatio:1.12,
  quietMinPriceAccelerationPct:0.03,
  quietDeepMinParticipationScore:58,
  exceptionalRotationBypassSlots:5,
  exceptionalVolumeAccelRatio:2.2,
  exceptionalTradeAccelRatio:1.8,
  exceptionalPriceAccelerationPct:0.15,
  rotationBypassMin24hMovePct:4,
  hardExtended24hMovePct:18,
  hardExtended1hMovePct:8,
  hardExtended15mMovePct:6,
  minAlertScore:82,
  preExpansionScore:70,
  breakoutDevelopingScore:80,
  watchEarlyScore:58,
  minMicroFingerprintScore:68,
  minMicroConfirmations:4,
  alertCooldownMs:10*60*1000,
  minRealertScoreDelta:5,
  retryAttempts:1,
  retryBaseMs:150,
  minActivityShockScore:76,
  activityShockCooldownMs:45*60*1000,
  maxActivityShockAlertsPerHour:6,
  fastShockHoldMs:8*60*1000,
  maxBackoffMs:1500,
  marketWideLightScanEnabled:true,
  marketWideCacheWarmupEnabled:true,
  marketWideLightScanCandidateLimit:48,
  marketWideLightScanRotationReserve:18,
  marketWideLightScanMinReadyCandidates:24,
  marketWideLightScanMinCoverageRatio:0.10,
  marketWideLightScanMaxCandleAgeMs:8*60*1000,
  marketWideLightScanMinClosedCandles:60,
  marketWideLightScanMaxClosedCandles:96,
  marketWideLightScanPoolActivationEnabled:true
});

function closed(rows,now=Date.now()){
  return (Array.isArray(rows)?rows:[]).filter(c=>
    c?.closed!==false &&
    finiteNumberOr(c?.openTime,null)!==null &&
    finiteNumberOr(c?.closeTime,null)!==null &&
    Number(c.closeTime)<=now &&
    finiteNumberOr(c?.open,null)!==null &&
    finiteNumberOr(c?.high,null)!==null &&
    finiteNumberOr(c?.low,null)!==null &&
    finiteNumberOr(c?.close,null)!==null &&
    Number(c.open)>0 &&
    Number(c.high)>=Math.max(Number(c.open),Number(c.close)) &&
    Number(c.low)<=Math.min(Number(c.open),Number(c.close)) &&
    Number(c.low)>0 &&
    Number(c.close)>0 &&
    finiteNumberOr(c?.volume,null)!==null &&
    Number(c.volume)>=0
  ).sort((a,b)=>Number(a.openTime)-Number(b.openTime));
}

function closes(rows){return rows.map(x=>Number(x.close)).filter(Number.isFinite);}
function returns(rows,n=1){
  if(rows.length<=n)return null;
  const a=Number(rows.at(-(n+1))?.close),b=Number(rows.at(-1)?.close);
  return a>0&&b>0?(b/a-1)*100:null;
}
function rollingReturns(rows,n=1){
  const out=[];for(let i=n;i<rows.length;i++){const a=Number(rows[i-n]?.close),b=Number(rows[i]?.close);if(a>0&&b>0)out.push((b/a-1)*100);}return out;
}
function trueRanges(rows){
  const out=[];for(let i=1;i<rows.length;i++){const h=Number(rows[i].high),l=Number(rows[i].low),pc=Number(rows[i-1].close);if(h>0&&l>0&&pc>0)out.push(Math.max(h-l,Math.abs(h-pc),Math.abs(l-pc)));}return out;
}
function atr(rows,len=14){const tr=trueRanges(rows);return tr.length>=len?mean(tr.slice(-len)):null;}
function ema(xs,p=20){
  const x=xs.map(Number).filter(Number.isFinite);if(x.length<p)return null;const k=2/(p+1);let e=mean(x.slice(0,p));for(const v of x.slice(p))e=k*v+(1-k)*e;return e;
}
function emaSeries(xs,p=20){
  const x=xs.map(Number).filter(Number.isFinite);if(x.length<p)return [];
  const k=2/(p+1);let e=mean(x.slice(0,p));const out=Array(p-1).fill(null);out.push(e);for(const v of x.slice(p)){e=k*v+(1-k)*e;out.push(e);}return out;
}
function std(xs){const m=mean(xs);return xs.length?Math.sqrt(mean(xs.map(v=>(v-m)**2))||0):null;}
function bollinger(rows,len=20){
  const a=closes(rows).slice(-len);if(a.length<len)return null;
  const mid=mean(a),sd=std(a)||0;
  return {mid,upper:mid+2*sd,lower:mid-2*sd,width:mid>0?4*sd/mid*100:null};
}
function bbWidthHistory(rows,len=20,count=30){
  const out=[];for(let i=1;i<=count;i++){const end=rows.length-i;if(end>=len){const b=bollinger(rows.slice(0,end+1),len);if(Number.isFinite(b?.width))out.push(b.width);}}return out;
}
function rsi(rows,len=14){
  const x=closes(rows);if(x.length<len+1)return null;let g=0,l=0;
  for(let i=1;i<=len;i++){const d=x[i]-x[i-1];if(d>=0)g+=d;else l-=d;}
  let ag=g/len,al=l/len;
  for(let i=len+1;i<x.length;i++){const d=x[i]-x[i-1];ag=(ag*(len-1)+Math.max(0,d))/len;al=(al*(len-1)+Math.max(0,-d))/len;}
  return al===0?100:100-(100/(1+ag/al));
}
function macd(rows){
  const x=closes(rows),fast=ema(x,12),slow=ema(x,26);if(fast==null||slow==null)return null;
  const line=fast-slow;
  const lines=[];for(let i=26;i<=x.length;i++){const f=ema(x.slice(0,i),12),s=ema(x.slice(0,i),26);if(f!=null&&s!=null)lines.push(f-s);}
  const signal=ema(lines,9);return {line,signal,histogram:signal==null?null:line-signal};
}
function adx(rows,len=14){
  if(rows.length<len*2+2)return null;
  const tr=[],plus=[],minus=[];
  for(let i=1;i<rows.length;i++){
    const h=Number(rows[i].high),l=Number(rows[i].low),ph=Number(rows[i-1].high),pl=Number(rows[i-1].low),pc=Number(rows[i-1].close);
    const up=h-ph,down=pl-l;
    tr.push(Math.max(h-l,Math.abs(h-pc),Math.abs(l-pc)));
    plus.push(up>down&&up>0?up:0);minus.push(down>up&&down>0?down:0);
  }
  const vals=[];for(let i=len;i<=tr.length;i++){
    const t=mean(tr.slice(i-len,i))||0,p=mean(plus.slice(i-len,i))||0,m=mean(minus.slice(i-len,i))||0;
    const pdi=t?100*p/t:0,mdi=t?100*m/t:0,dx=(pdi+mdi)>0?100*Math.abs(pdi-mdi)/(pdi+mdi):0;
    vals.push({pdi,mdi,dx});
  }
  if(vals.length<len)return null;
  const recent=vals.at(-len),adxVal=mean(vals.slice(-len).map(x=>x.dx));
  return {adx:adxVal,pdi:recent.pdi,mdi:recent.mdi};
}
function vwap(rows,len=20){
  const a=rows.slice(-len);let pv=0,q=0;
  for(const c of a){const qq=Number(c.quoteVolume??(Number(c.volume)*Number(c.close)));if(qq>=0&&Number(c.close)>0){pv+=Number(c.close)*qq;q+=qq;}}
  return q>0?pv/q:null;
}
function obv(rows){
  let v=0;const out=[];
  for(let i=0;i<rows.length;i++){if(i){const c=Number(rows[i].close),p=Number(rows[i-1].close);if(c>p)v+=Number(rows[i].volume)||0;else if(c<p)v-=Number(rows[i].volume)||0;}out.push(v);}
  return out;
}
function obvSlope(rows){
  const o=obv(rows).slice(-20);if(o.length<10)return null;const first=o[0],last=o.at(-1),base=Math.max(1,Math.abs(first)+Math.abs(last));return (last-first)/base;
}
function closePosition(rows,len=30){
  const a=rows.slice(-len);if(!a.length)return null;const hi=Math.max(...a.map(x=>Number(x.high))),lo=Math.min(...a.map(x=>Number(x.low))),last=Number(a.at(-1).close);return hi>lo?(last-lo)/(hi-lo)*100:null;
}
function pivotLows(rows){
  const out=[];for(let i=2;i<rows.length-2;i++){const l=Number(rows[i].low);if(l<=Number(rows[i-1].low)&&l<=Number(rows[i-2].low)&&l<=Number(rows[i+1].low)&&l<=Number(rows[i+2].low))out.push({index:i,price:l});}return out;
}
function higherLowScore(rows){
  const p=pivotLows(rows);if(p.length<2)return {score:45,higher_low:false};
  const a=p.at(-2)?.price,b=p.at(-1)?.price;const hl=Number.isFinite(a)&&Number.isFinite(b)&&b>a;
  return {score:hl?88:48,higher_low:hl,last_two_pivots:[a,b]};
}
function breakoutInfo(rows,len=20){
  if(rows.length<len+1)return {score:45,distance_pct:null,broken:false,resistance:null};
  const prior=rows.slice(-(len+1),-1);const resistance=Math.max(...prior.map(x=>Number(x.high)));const price=Number(rows.at(-1).close);
  if(!(resistance>0)||!(price>0))return {score:45,distance_pct:null,broken:false,resistance:null};
  const d=(price/resistance-1)*100;const broken=d>=0;
  return {score:broken?98:clamp(100-Math.abs(d)*40),distance_pct:d,broken,resistance};
}
function rangeCompression(rows,len=12){
  const recent=rows.slice(-len).map(x=>Math.abs(Number(x.high)-Number(x.low))/Math.max(Number(x.close),1e-12)*100);
  const base=rows.slice(-len*4,-len).map(x=>Math.abs(Number(x.high)-Number(x.low))/Math.max(Number(x.close),1e-12)*100);
  const r=median(recent),b=median(base);
  if(!(Number.isFinite(r)&&Number.isFinite(b)&&b>0))return {score:45,ratio:null};
  return {score:clamp(92-(r/b)*70),ratio:r/b};
}
function rvol(rows,len=20){
  if(rows.length<len+1)return null;
  const current=Number(rows.at(-1).volume),base=median(rows.slice(-len-1,-1).map(x=>Number(x.volume)));
  return Number.isFinite(current)&&Number.isFinite(base)&&base>0?current/base:null;
}
function quoteRvol(rows,len=20){
  if(rows.length<len+1)return null;
  const current=Number(rows.at(-1).quoteVolume),base=median(rows.slice(-len-1,-1).map(x=>Number(x.quoteVolume)));
  return Number.isFinite(current)&&Number.isFinite(base)&&base>0?current/base:null;
}
function takerRatio(rows,len=5){
  const a=rows.slice(-len),buy=a.reduce((s,x)=>s+Math.max(0,Number(x.takerBuyBaseVolume)||0),0),vol=a.reduce((s,x)=>s+Math.max(0,Number(x.volume)||0),0);
  return vol>0?buy/vol:null;
}
function takerBaseline(rows){
  const a=rows.slice(-31,-5);if(a.length<10)return null;
  const ratios=a.map(x=>{const v=Number(x.volume),b=Number(x.takerBuyBaseVolume);return v>0?b/v:null;}).filter(Number.isFinite);
  return median(ratios);
}
function pressureScore(rows){
  const br=takerRatio(rows,5),base=takerBaseline(rows),delta=Number.isFinite(br)&&Number.isFinite(base)?br-base:null;
  return {score:Number.isFinite(br)?clamp(50+(br-.5)*300+(delta||0)*450):45,buy_ratio:br,buy_delta:delta};
}
function atrExpansion(rows){
  const now=atr(rows,14),hist=[];for(let i=1;i<=20;i++){const end=rows.length-i;if(end>=16){const a=atr(rows.slice(0,end+1),14);if(Number.isFinite(a))hist.push(a);}}
  const base=median(hist);return {ratio:Number.isFinite(now)&&Number.isFinite(base)&&base>0?now/base:null,score:Number.isFinite(now)&&Number.isFinite(base)&&base>0?clamp(50+(now/base-1)*90):45,current_atr:now};
}
function bbExpansion(rows){
  const b=bollinger(rows,20),hist=bbWidthHistory(rows,20,24),base=median(hist);
  const ratio=Number.isFinite(b?.width)&&Number.isFinite(base)&&base>0?b.width/base:null;
  const squeeze=Number.isFinite(base)&&Number.isFinite(b?.width)?clamp(100-(b.width/Math.max(base,1e-9))*70):45;
  const release=Number.isFinite(ratio)?clamp(50+(ratio-1)*90):45;
  return {width:b?.width??null,ratio,score:clamp(squeeze*.55+release*.45),squeeze_score:squeeze,release_score:release};
}
function mtfAlignment(series){
  const s15=series['15m'],s1=series['1h'],s4=series['4h'];if(!s15?.length||!s1?.length||!s4?.length)return {score:45,details:{}};
  const c15=Number(s15.at(-1).close),c1=Number(s1.at(-1).close),c4=Number(s4.at(-1).close);
  const e15a=ema(closes(s15),9),e15b=ema(closes(s15),21),e1a=ema(closes(s1),20),e1b=ema(closes(s1),50),e4a=ema(closes(s4),20),e4b=ema(closes(s4),50);
  const hits=[
    c15>e15a&&e15a>=e15b,
    c1>e1a&&e1a>=e1b,
    c4>e4a&&e4a>=e4b
  ].filter(Boolean).length;
  return {score:([45,68,84,94][hits]??45),details:{hits,price_above_ema_15m:c15>e15a,price_above_ema_1h:c1>e1a,price_above_ema_4h:c4>e4a}};
}
function marketRegime(marketContext){
  const m5=marketContext?.fiveMinute||[],m1=marketContext?.oneHour||[];if(m5.length<12||m1.length<10)return {score:50,label:'UNKNOWN'};
  const r5=returns(m5,3),r1=returns(m1,3),e20=ema(closes(m1),20),last=Number(m1.at(-1)?.close);
  const bullish=(r5??0)>0&&(r1??0)>0&&Number.isFinite(e20)&&last>e20;
  const bearish=(r5??0)<0&&(r1??0)<0&&Number.isFinite(e20)&&last<e20;
  return {score:bullish?85:bearish?28:55,label:bullish?'BULLISH':bearish?'BEARISH':'MIXED',return_5m:r5,return_1h:r1};
}
function fakeoutFlag(rows,len=20){
  if(rows.length<len+3)return {flag:false,score:50};
  const prior=rows.slice(-(len+2),-2),res=Math.max(...prior.map(x=>Number(x.high)));
  const prev=rows.at(-2),last=rows.at(-1);
  const prevHigh=Number(prev?.high),prevClose=Number(prev?.close),lastClose=Number(last?.close);
  const flag=prevHigh>res&&prevClose<res&&lastClose<res;
  return {flag,score:flag?22:50};
}
export function assessContinuationConfirmation({
  candles=[],breakoutLevel=null,volumeRatio=null,tradeRatio=null,takerBuyRatio=null,falseBreakout=false
}={}){
  const rows=Array.isArray(candles)?candles:[];
  const level=Number(breakoutLevel);
  if(rows.length<3||!Number.isFinite(level)||level<=0){
    return {stage:'DATA_INSUFFICIENT',confirmed:false,score:null,level_held:false,
      reasons:['CONTINUATION_EVIDENCE_INSUFFICIENT']};
  }
  const previous=rows.at(-2),last=rows.at(-1);
  const lastClose=Number(last?.close),previousClose=Number(previous?.close),previousLow=Number(previous?.low);
  const broke=Number.isFinite(lastClose)&&lastClose>=level;
  const previousCloseHeld=Number.isFinite(previousClose)&&previousClose>=level*.997;
  const retestHeld=Number.isFinite(previousLow)&&previousLow>=level*.985&&previousLow<=level*1.005&&broke;
  const levelHeld=broke&&(previousCloseHeld||retestHeld)&&!falseBreakout;
  const volumeConfirmed=Number.isFinite(Number(volumeRatio))&&Number(volumeRatio)>=1.10;
  const tradesConfirmed=Number.isFinite(Number(tradeRatio))&&Number(tradeRatio)>=1.05;
  const flowConfirmed=Number.isFinite(Number(takerBuyRatio))&&Number(takerBuyRatio)>=0.515;
  const score=clamp((levelHeld?40:0)+(volumeConfirmed?20:0)+(tradesConfirmed?15:0)+(flowConfirmed?15:0)+(falseBreakout?0:10));
  const confirmed=levelHeld&&volumeConfirmed&&tradesConfirmed&&flowConfirmed;
  const reasons=[
    !broke?'BREAKOUT_LEVEL_NOT_HELD':null,
    broke&&!levelHeld?'BREAKOUT_HOLD_OR_RETEST_NOT_CONFIRMED':null,
    !volumeConfirmed?'VOLUME_PARTICIPATION_NOT_SUSTAINED':null,
    !tradesConfirmed?'TRADE_PARTICIPATION_NOT_SUSTAINED':null,
    !flowConfirmed?'AGGRESSIVE_BUY_FLOW_NOT_CONFIRMED':null,
    falseBreakout?'FALSE_BREAKOUT_DETECTED':null,
    confirmed?'BREAKOUT_CONTINUATION_CONFIRMED':null
  ].filter(Boolean);
  return {stage:confirmed?'CONTINUATION_CONFIRMED':broke?'BREAKOUT_UNCONFIRMED':'WAITING_FOR_BREAKOUT',
    confirmed,score,level_held:levelHeld,breakout_level:level,last_close:lastClose,previous_close:previousClose,
    previous_low:previousLow,volume_ratio:Number.isFinite(Number(volumeRatio))?Number(volumeRatio):null,
    trade_ratio:Number.isFinite(Number(tradeRatio))?Number(tradeRatio):null,
    taker_buy_ratio:Number.isFinite(Number(takerBuyRatio))?Number(takerBuyRatio):null,
    retest_held:retestHeld,false_breakout:Boolean(falseBreakout),reasons};
}

function depthSignals(book,price,config){
  if(!book||!Array.isArray(book.bids)||!Array.isArray(book.asks)||!book.bids.length||!book.asks.length)return {available:false,score:null,imbalance:null,spread_bps:null,depth_notional:null};
  const mid=(Number(book.bids[0]?.[0])+Number(book.asks[0]?.[0]))/2;
  if(!(mid>0))return {available:false,score:null,imbalance:null,spread_bps:null,depth_notional:null};
  let bid=0,ask=0;
  for(const [p,q] of book.bids){const px=Number(p),qty=Number(q);if(px>=mid*.995&&qty>=0)bid+=px*qty;}
  for(const [p,q] of book.asks){const px=Number(p),qty=Number(q);if(px<=mid*1.005&&qty>=0)ask+=px*qty;}
  const total=bid+ask,imbalance=total>0?(bid-ask)/total:0,spread=((Number(book.asks[0][0])-Number(book.bids[0][0]))/mid)*10000;
  const liquidity=assessLiquidity({book,ticker24h:{quoteVolume:0,count:0}},config.minLiquidityQuality);
  const spreadScore=clamp(100-spread*5),imbalanceScore=clamp(50+imbalance*180);
  return {available:true,score:clamp(spreadScore*.35+imbalanceScore*.45+clamp(Math.log10(Math.max(1,total))*12)*.20),imbalance,spread_bps:spread,depth_notional:total,bid_depth:bid,ask_depth:ask};
}

function dataGate(series,now,config,{historicalReplay=false,allowMissingDepth=false}={}){
  const issues=[],available=[],missing=[];
  const limits={1:config.freshness1mMs,5:config.freshness5mMs,15:config.freshness15mMs,60:config.freshness1hMs,240:config.freshness4hMs};
  for(const [tf,arr] of Object.entries(series)){
    const raw=Array.isArray(arr)?arr:[];
    // Inspect future timestamps BEFORE removing the current/open candle.
    issues.push(...futureIssues(raw,now));
    const rows=closed(raw,now);
    if(rows.length){available.push(tf);const v=validateSeries(rows,tf);if(!v.valid)issues.push(...v.issues);}
    else missing.push(tf);
    if(rows.length){const age=now-Number(rows.at(-1).closeTime);const key=tf==='1m'?1:tf==='5m'?5:tf==='15m'?15:tf==='1h'?60:240;if(age>Number(limits[key]??config.freshness15mMs))issues.push('STALE_DATA:'+tf);}
  }
  const required=['1m','5m','15m','1h','4h'];
  const ratio=available.length/required.length;
  const quality=issues.length?0:clamp(55+ratio*45);
  if(missing.length)issues.push('MISSING_TIMEFRAME:'+missing.join(','));
  return {valid:issues.length===0&&ratio===1&&quality>=config.minDataQuality,quality,issues,available,missing,latest_closed:{
    '1m':closed(series['1m']||[],now).at(-1)?.closeTime??null,
    '5m':closed(series['5m']||[],now).at(-1)?.closeTime??null,
    '15m':closed(series['15m']||[],now).at(-1)?.closeTime??null,
    '1h':closed(series['1h']||[],now).at(-1)?.closeTime??null,
    '4h':closed(series['4h']||[],now).at(-1)?.closeTime??null
  },historical_replay:historicalReplay,allow_missing_depth:allowMissingDepth};
}

export function buildEarlyExpansionEvidence({series={},ticker={},depth=null,liveAggTrades=null,marketContext={},fastContext={},now=Date.now(),config={},historicalReplay=false}={}){
  const cfg={...EARLY_EXPANSION_RADAR_DEFAULTS,...config};
  const s={
    '1m':closed(series['1m']||[],now),
    '5m':closed(series['5m']||[],now),
    '15m':closed(series['15m']||[],now),
    '1h':closed(series['1h']||[],now),
    '4h':closed(series['4h']||[],now)
  };
  // Pass the raw series to the gate so future timestamps are rejected before
  // the closed-candle filter removes them.
  const gate=dataGate(series,now,cfg,{historicalReplay,allowMissingDepth:historicalReplay});
  const activityShock=assessQuietBaseActivityShock({fiveMinute:s['5m'],ticker,now,config:cfg});
  const quietBasePreExpansion=assessQuietBasePreExpansion({fiveMinute:series['5m']||[],ticker,now,dataReady:gate.valid&&finiteNumberOr(ticker.priceChange24h,null)!==null,dataIssues:gate.valid&&finiteNumberOr(ticker.priceChange24h,null)!==null?gate.issues:[...gate.issues,'TICKER_24H_CHANGE_UNKNOWN'],config:cfg});
  const p=finite(ticker.lastPrice,null);
  // Unknown daily movement must never be treated as a quiet 0% move.
  const dailyMovePct=hasFiniteNumber(ticker.priceChange24h)?Number(ticker.priceChange24h):null;
  if(!(p>0))return {score:null,decision_band:'DATA_INSUFFICIENT',pre_expansion_stage:'DATA_INSUFFICIENT',pre_expansion_fingerprint:{stage:'DATA_INSUFFICIENT',reason:'INVALID_PRICE'},activity_shock:activityShock,data_quality:0,liquidity_quality:null,data_stale:true,risk_flags:['INVALID_PRICE'],reason_codes:['INVALID_PRICE'],gates:gate};
  const r1=returns(s['1m'],1),r10=returns(s['1m'],10),r5=returns(s['5m'],1),r15=returns(s['15m'],1),r1h=returns(s['1h'],1),r4h=returns(s['4h'],1);
  const r5_3=returns(s['5m'],3),r15_3=returns(s['15m'],3);
  const rv1=rvol(s['1m'],30),rv5=rvol(s['5m'],20),rv15=rvol(s['15m'],20);
  const qrv5=quoteRvol(s['5m'],20);
  const pressure=pressureScore(s['1m']);
  const bb=bbExpansion(s['5m']);
  const atrx=atrExpansion(s['5m']);
  const vwap5=vwap(s['5m'],20),vwapDistance=Number.isFinite(vwap5)&&vwap5>0?(p/vwap5-1)*100:null;
  const ema15a=ema(closes(s['15m']),9),ema15b=ema(closes(s['15m']),21);
  const ema1a=ema(closes(s['1h']),20),ema1b=ema(closes(s['1h']),50);
  const mac=macd(s['1h']),adxv=adx(s['1h']);
  const hl=higherLowScore(s['15m']);
  const br5=breakoutInfo(s['5m'],20),br15=breakoutInfo(s['15m'],20);
  const comp=rangeCompression(s['5m'],12);
  const obv=obvSlope(s['5m']);
  const liq=depthSignals(depth,p??0,cfg);
  const liqQuality=historicalReplay?null:(Number.isFinite(depth?.bids?.length)&&Number.isFinite(depth?.asks?.length)?finite(assessLiquidity({book:depth,ticker24h:{quoteVolume:Number(ticker.quoteVolume24h),count:Number(ticker.tradeCount24h)}},cfg.minLiquidityQuality).quality,null):null);
  const market=marketRegime(marketContext);
  const btcRows=closed(marketContext?.fiveMinute||[],now);
  const unifiedFeatureEngine=buildUnifiedFeatureSnapshot({
    symbol:ticker.symbol,candles:s['5m'],ticker,benchmarkCandles:btcRows,
    marketBaseline24hPct:marketContext?.marketMedianChange24hPct,depth,liveAggTrades,
    now,config:{minClosedCandles:20,maxCandleAgeMs:cfg.freshness5mMs??8*60_000,
      maxMove24hPct:cfg.maxQuiet24hMovePct??8,
      maxMove15mPct:cfg.hardExtended15mMovePct??6,
      maxMove1hPct:cfg.hardExtended1hMovePct??8,
      maxMove1hAtr:4,maxMove15mAtr:2.8,maxSpreadBps:cfg.maxSpreadBps??22}
  });
  const roleEvidence=buildRadarRoleEvidence({candles:s['5m'],relativeCandles:s['5m'],benchmarkCandles:btcRows,now,intervalMs:5*60_000,relativeIntervalMs:5*60_000,volumeRatio:rv5,tradeRatio:microTradeRvol(s['5m']),takerBuyRatio:pressure.buy_ratio,marketExcessPct:hasFiniteNumber(ticker.priceChange24h)&&hasFiniteNumber(marketContext?.marketMedianChange24hPct)?Number(ticker.priceChange24h)-Number(marketContext.marketMedianChange24hPct):null,peerExcessPct:hasFiniteNumber(ticker.relativeStrengthPeer24hPct)?Number(ticker.relativeStrengthPeer24hPct):null,lookbackBars:20});
  const rsi1h=rsi(s['1h'],14);
  const historicalFollowThrough=buildHistoricalFollowThrough(s['5m'],now,{shortBars:6,longBars:24});
  const historicalScore=Number(historicalFollowThrough.score)||50;
  const historicalWeak=Number(historicalFollowThrough.samples)>=5&&historicalScore<48;
  const volumeAccel=clamp(50+
    ((rv1??1)-1)*28+
    ((rv5??1)-1)*18+
    ((qrv5??1)-1)*12+
    Math.max(0,Number(fastContext.volume_accel_ratio||1)-1)*20
  );
  const rvolPersistence=clamp(
    ((rv1??1)>=1.15?72:50)+
    ((rv5??1)>=1.20?18:0)+
    ((rv15??1)>=1.15?10:0)
  );
  const pressureScoreValue=clamp(pressure.score);
  const breakout=clamp(br5.score*.65+br15.score*.35);
  const compressionExpansion=clamp(bb.score*.60+comp.score*.40);
  const volatilityExpansion=clamp(atrx.score*.75+clamp(50+Math.max(0,Number(fastContext.price_acceleration_pct||0))*120)*.25);
  const vwapScore=Number.isFinite(vwapDistance)?clamp(50+vwapDistance*110):45;
  const emaRibbonScore=ema15a!=null&&ema15b!=null&&ema1a!=null&&ema1b!=null?
    clamp((ema15a>ema15b?68:38)*.45+(ema1a>ema1b?72:38)*.35+(Number(ticker.lastPrice)>ema15a?82:42)*.20):45;
  const momentumIndicatorScore=clamp(
    (adxv?.adx>=15&&adxv?.pdi>adxv?.mdi?82:45)*.32+
    (mac?.histogram>0?74:42)*.28+
    (rsi1h>=50&&rsi1h<=72?72:rsi1h>72?48:38)*.20+
    (obv!=null&&obv>0?70:50)*.20
  );
  const mtf=mtfAlignment(s);
  const orderbookScore=liq.available?liq.score:50;
  const liquidityScore=historicalReplay?50:(liqQuality??0);
  const dataScore=gate.quality;
  const quiet24=dailyMovePct===null?45:clamp(100-Math.abs(dailyMovePct)*5);
  const instant=finite(fastContext.price_change_pct,0);
  const accel=finite(fastContext.price_acceleration_pct,0);
  const pumpRisk=(
    instant>=2.5||
    Number(r5_3||0)>=5||
    Number(r15_3||0)>=8
  )&&(
    historicalReplay?false:
    (liquidityScore<cfg.minLiquidityQuality || (dailyMovePct!==null&&dailyMovePct>=cfg.hardExtended24hMovePct))
  );
  const dumpRisk=(
    instant<=-2.5||
    Number(r5_3||0)<=-5||
    Number(r15_3||0)<=-8
  )&&(
    historicalReplay?false:
    (liquidityScore<cfg.minLiquidityQuality || (dailyMovePct!==null&&dailyMovePct<=-cfg.hardExtended24hMovePct))
  );
  const highRisk=pumpRisk;
  // Anti-chase is directional: a mature upward move is extended, while a prior selloff
  // is handled by dump-risk and market/liquidity gates rather than mislabeled as a late pump.
  const extended=(
    (dailyMovePct!==null&&dailyMovePct>=cfg.hardExtended24hMovePct)||
    (Number(r1h)||0)>=cfg.hardExtended1hMovePct||
    (Number(r15)||0)>=cfg.hardExtended15mMovePct||
    unifiedFeatureEngine.stage==='ALREADY_EXTENDED'
  );
  const scoreParts={
    volume_acceleration:volumeAccel,
    rvol_persistence:rvolPersistence,
    compression_expansion:compressionExpansion,
    breakout_proximity:breakout,
    higher_low:hl.score,
    buy_sell_pressure:pressureScoreValue,
    orderbook_imbalance:orderbookScore,
    liquidity_quality:liqQuality??null,
    volatility_expansion:volatilityExpansion,
    mtf_alignment:mtf.score,
    market_regime:market.score,
    freshness_data_quality:dataScore,
    historical_followthrough:historicalScore,
    unified_feature_engine:unifiedFeatureEngine.score
  };
  const weighted=[
    ['volume_acceleration',.12],['rvol_persistence',.11],['compression_expansion',.12],
    ['breakout_proximity',.10],['higher_low',.07],['buy_sell_pressure',.08],['orderbook_imbalance',.08],
    ['liquidity_quality',.08],['volatility_expansion',.09],['mtf_alignment',.09],
    ['market_regime',.04],['freshness_data_quality',.02],['historical_followthrough',.07],
    ['unified_feature_engine',.10]
  ];
  const usable=weighted.filter(([k])=>Number.isFinite(scoreParts[k]));
  const rawScore=usable.reduce((sum,[k,w])=>sum+scoreParts[k]*w,0)/usable.reduce((sum,[,w])=>sum+w,0);
  const gateIssues=[...gate.issues];
  if(dailyMovePct===null)gateIssues.push('TICKER_24H_CHANGE_UNKNOWN');
  if(!historicalReplay&&(!liq.available||liquidityScore<cfg.minLiquidityQuality))gateIssues.push('LIQUIDITY_INSUFFICIENT');
  if(!historicalReplay&&liq.available&&Number(liq.spread_bps)>cfg.maxSpreadBps)gateIssues.push('WIDE_SPREAD');
  if(extended)gateIssues.push('ALREADY_EXTENDED');
  if(fakeoutFlag(s['5m']).flag||roleEvidence.failed_breakout.detected)gateIssues.push('RECENT_FAKEOUT');
  if(historicalWeak)gateIssues.push('HISTORICAL_FOLLOWTHROUGH_WEAK');
  const earlyScore=dailyMovePct!==null&&gate.valid&&gateIssues.every(x=>!['ALREADY_EXTENDED','TICKER_24H_CHANGE_UNKNOWN','LIQUIDITY_INSUFFICIENT','WIDE_SPREAD','RECENT_FAKEOUT','HISTORICAL_FOLLOWTHROUGH_WEAK'].includes(x))&&!highRisk&&!dumpRisk&&!historicalReplay
    ? Number(clamp(rawScore).toFixed(1)):null;
  const policyIssues=gateIssues.filter(x=>!gate.issues.includes(x));
  const legacyDecisionBand=decideEarlyExpansionBand({
    gateValid:gate.valid,gateIssues:gate.issues,policyIssues,highRiskPump:highRisk,extended,
    historicalReplay,earlyScore,breakoutBroken:br5.broken,r5_3,atrRatio:atrx.ratio,cfg
  });
  const coinReturn15m=returns(s['5m'],3),btcReturn15m=returns(btcRows,3);
  const relativeStrengthBtcPct=Number.isFinite(coinReturn15m)&&Number.isFinite(btcReturn15m)?coinReturn15m-btcReturn15m:
    (hasFiniteNumber(fastContext?.micro_fingerprint?.metrics?.relative_strength_5m_pct)?Number(fastContext.micro_fingerprint.metrics.relative_strength_5m_pct):null);
  const volumeTrend=measureGradualParticipation(s['5m'].map(x=>x.quoteVolume??x.volume));
  const tradeTrend=measureGradualParticipation(s['5m'].map(x=>x.tradeCount));
  const volumeRatios=[rv1,rv5,qrv5,fastContext.volume_accel_ratio].filter(Number.isFinite);
  const tradeRatios=[fastContext.trade_accel_ratio,fastContext.micro_fingerprint?.metrics?.trade_rvol_1m,fastContext.micro_fingerprint?.metrics?.trade_rvol_5m].filter(Number.isFinite);
  const atrPct=Number.isFinite(atrx.current_atr)&&p>0?atrx.current_atr/p*100:null;
  const resistanceDistanceAtr=Number.isFinite(br5.distance_pct)&&Number.isFinite(atrPct)&&atrPct>0?-br5.distance_pct/atrPct:null;
  const falseBreakout=fakeoutFlag(s['5m']).flag||fakeoutFlag(s['15m']).flag||roleEvidence.failed_breakout.detected;
  const preExpansion=assessPreExpansionFingerprint({
    dataReady:gate.valid&&p>0&&dailyMovePct!==null,dailyChangePct:ticker.priceChange24h,lastPrice:p,
    maxMove24hPct:Math.min(8,Number(cfg.maxQuiet24hMovePct??8)),
    maxMove5mPct:2.5,maxMove10mPct:3.8,maxMove15mPct:6,
    baseScore:hl.score*.42+compressionExpansion*.35+quiet24*.23,
    higherLowScore:hl.score,compressionScore:compressionExpansion,
    compressionRatio:comp.ratio,rangeCompressionRatio:comp.ratio,bollingerRatio:bb.ratio,atrRatio:atrx.ratio,
    volumeRatio:volumeRatios.length?Math.max(...volumeRatios):null,
    tradeRatio:tradeRatios.length?Math.max(...tradeRatios):null,
    volumeTrend,tradeTrend,relativeStrengthBtcPct,
    relativeStrengthMarketPct:hasFiniteNumber(ticker.priceChange24h)&&hasFiniteNumber(marketContext?.marketMedianChange24hPct)?Number(ticker.priceChange24h)-Number(marketContext.marketMedianChange24hPct):null,
    resistanceDistanceAtr,breakoutConfirmed:br5.broken,falseBreakout,
    return5mPct:r5,return10mPct:null,return15mPct:r5_3,
    alreadyExtended:extended
  });
  preExpansion.quiet_base_pre_expansion=quietBasePreExpansion;
  preExpansion.unified_feature_engine=unifiedFeatureEngine;
  if(quietBasePreExpansion.classification==='PRE_EXPANSION'&&earlyScore!==null&&gate.valid&&!extended&&!historicalReplay){
    preExpansion.stage='PRE_EXPANSION';
    preExpansion.reason='QUIET_BASE_PRE_EXPANSION_CONFIRMED';
  }
  let decisionBand=preExpansion.stage;
  const continuation=assessContinuationConfirmation({
    candles:s['5m'],breakoutLevel:br5.resistance,volumeRatio:rv5,
    tradeRatio:tradeRatios.length?Math.max(...tradeRatios):microTradeRvol(s['1m'])??microTradeRvol(s['5m']),
    takerBuyRatio:pressure.buy_ratio,falseBreakout
  });
  // Promote only an independently qualified, non-extended setup. The existing
  // data/liquidity gates, anti-chase filter and failed-breakout veto stay mandatory.
  if(gate.valid&&earlyScore!==null&&!extended&&!falseBreakout&&!historicalReplay&&
     preExpansion.stage!=='ALREADY_EXTENDED'&&preExpansion.stage!=='DATA_INSUFFICIENT'){
    if(unifiedFeatureEngine.stage==='PRE_EXPANSION'&&
       ['WATCH_EARLY','NO_SIGNAL'].includes(preExpansion.stage)){
      preExpansion.stage='PRE_EXPANSION';
      preExpansion.reason='UNIFIED_FEATURE_ENGINE_COMPRESSED_BASE_AND_BUY_FLOW';
    }else if(unifiedFeatureEngine.stage==='BREAKOUT_DEVELOPING'&&continuation.confirmed&&
       ['WATCH_EARLY','NO_SIGNAL','PRE_EXPANSION'].includes(preExpansion.stage)){
      preExpansion.stage='BREAKOUT_DEVELOPING';
      preExpansion.reason='UNIFIED_FEATURE_ENGINE_CLOSED_BREAKOUT_WITH_CONTINUATION';
    }
  }
  decisionBand=preExpansion.stage;

  const riskFlags=[
    extended?'ALREADY_EXTENDED':null,
    highRisk?'HIGH_RISK_PUMP':null,
    dumpRisk?'HIGH_RISK_DUMP':null,
    !liq.available&&!historicalReplay?'ORDERBOOK_UNAVAILABLE':null,
    liq.available&&Number(liq.spread_bps)>cfg.maxSpreadBps?'WIDE_SPREAD':null,
    gate.issues.find(x=>x.startsWith('STALE_DATA'))?'STALE_DATA':null,
    gate.issues.find(x=>x.startsWith('MISSING_TIMEFRAME'))?'MISSING_TIMEFRAME':null,
    (fakeoutFlag(s['5m']).flag||roleEvidence.failed_breakout.detected)?'RECENT_FAKEOUT':null,
    br5.broken&&!continuation.confirmed?'CONTINUATION_NOT_CONFIRMED':null,
    market.label==='BEARISH'?'MARKET_REGIME_BEARISH':null,
    historicalWeak?'HISTORICAL_FOLLOWTHROUGH_WEAK':null
  ].filter(Boolean);
  const reasons=[
    rv5>=1.2?'RVOL_5M_ACCELERATION':null,
    rv1>=1.15?'RVOL_1M_ACCELERATION':null,
    Number.isFinite(fastContext.volume_accel_ratio)&&fastContext.volume_accel_ratio>=1.4?'FAST_VOLUME_ACCELERATION':null,
    Number.isFinite(fastContext.price_change_pct)&&fastContext.price_change_pct>=0.25?'FAST_PRICE_ACCELERATION':null,
    bb.ratio!=null&&bb.ratio>1.03?'BB_EXPANSION_AFTER_COMPRESSION':null,
    br5.distance_pct!=null&&br5.distance_pct>-1.5?'NEAR_5M_RESISTANCE':null,
    hl.higher_low?'HIGHER_LOW_SEQUENCE':null,
    pressure.buy_ratio!=null&&pressure.buy_ratio>=0.515?'TAKER_BUY_PRESSURE':null,
    liq.available&&liq.imbalance>=0.08?'BID_ASK_IMBALANCE':null,
    atrx.ratio!=null&&atrx.ratio>=1.08?'ATR_EXPANSION':null,
    vwapDistance!=null&&vwapDistance>=0?'VWAP_RECLAIM_OR_ABOVE':null,
    mtf.score>=68?'MTF_ALIGNMENT':null,
    adxv?.pdi>adxv?.mdi&&adxv?.adx>=15?'ADX_PLUS_DI':null,
    mac?.histogram>0?'MACD_POSITIVE_HISTOGRAM':null,
    rsi1h>=50&&rsi1h<=72?'RSI_CONSTRUCTIVE':null,
    obv!=null&&obv>0?'OBV_RISING':null,
    market.label==='BULLISH'?'MARKET_REGIME_SUPPORTIVE':null,
    fakeoutFlag(s['5m']).flag?'FAKEOUT_PENALTY':null,
    roleEvidence.failed_breakout.detected?'FAILED_BREAKOUT_TRAP_RISK':null
  ].filter(Boolean);

  return {
    early_expansion_score:earlyScore,
    forensic_evidence_score:Number(clamp(rawScore).toFixed(1)),
    decision_band:decisionBand,
    pre_expansion_stage:preExpansion.stage,
    pre_expansion_fingerprint:preExpansion,
    unified_feature_engine:unifiedFeatureEngine,
    role_evidence:roleEvidence,
    activity_shock:activityShock,
    legacy_decision_band:legacyDecisionBand,
    data_quality:Number(gate.quality.toFixed(1)),
    data_stale:Boolean(gate.issues.some(x=>x.startsWith('STALE_DATA'))),
    liquidity_quality:historicalReplay?null:liqQuality,
    liquidity_quality_live:liqQuality,
    score_components:scoreParts,
    metrics:{
      price_change_1m_pct:r1,price_change_5m_pct:r5,price_change_10m_pct:r10,price_change_15m_pct:r15,price_change_1h_pct:r1h,price_change_4h_pct:r4h,
      price_change_5m_15m_agg_pct:r5_3,price_change_15m_45m_agg_pct:r15_3,
      fast_price_change_pct:instant,fast_price_acceleration_pct:accel,
      rvol_1m:rv1,rvol_5m:rv5,rvol_15m:rv15,quote_rvol_5m:qrv5,
      volume_ratio:volumeRatios.length?Math.max(...volumeRatios):null,
      trade_ratio:tradeRatios.length?Math.max(...tradeRatios):microTradeRvol(s['1m'])??microTradeRvol(s['5m']),
      taker_buy_ratio:pressure.buy_ratio,taker_buy_delta:pressure.buy_delta,
      bb_width:bb.width,bb_width_ratio:bb.ratio,compression_ratio:comp.ratio,
      atr_ratio:atrx.ratio,current_atr:atrx.current_atr,
      vwap:vwap5,vwap_distance_pct:vwapDistance,
      ema9_15m:ema15a,ema21_15m:ema15b,ema20_1h:ema1a,ema50_1h:ema1b,
      adx:adxv?.adx??null,plus_di:adxv?.pdi??null,minus_di:adxv?.mdi??null,
      macd_line:mac?.line??null,macd_signal:mac?.signal??null,macd_histogram:mac?.histogram??null,
      unified_feature_engine_stage:unifiedFeatureEngine.stage,
      unified_feature_engine_score:unifiedFeatureEngine.score,
      rsi_1h:rsi1h,obv_slope:obv,
      five_min_resistance:br5.resistance,five_min_breakout_distance_pct:br5.distance_pct,five_min_broken:br5.broken,
      fifteen_min_resistance:br15.resistance,fifteen_min_breakout_distance_pct:br15.distance_pct,
      higher_low:hl.higher_low,close_location_5m:closePosition(s['5m'],30),
      relative_strength_vs_btc_pct:relativeStrengthBtcPct,relative_strength_vs_market_pct:preExpansion.relative_strength_vs_market_pct,
      resistance_distance_atr:resistanceDistanceAtr,volume_participation_improving:preExpansion.volume_improving,
      trade_participation_improving:preExpansion.trades_improving,participation_trend_score:preExpansion.participation_trend_score,
      orderbook_imbalance:liq.imbalance,spread_bps:liq.spread_bps,depth_notional:liq.depth_notional,
      historical_followthrough_score:historicalScore,
      historical_followthrough_samples:historicalFollowThrough.samples,
      continuation_confirmation_score:continuation.score,
      continuation_confirmation_stage:continuation.stage,
      continuation_confirmed:continuation.confirmed,
      breakout_level_held:continuation.level_held,
      continuation_reasons:continuation.reasons,
      historical_hit_rate_30m:historicalFollowThrough.hit_rate_short,
      historical_hit_rate_2h:historicalFollowThrough.hit_rate_long
    },
    structure_metrics:{higher_low:hl,breakout_5m:br5,breakout_15m:br15,compression:comp,fakeout:fakeoutFlag(s['5m'])},
    trigger_evidence:{
      fast_scan:fastContext,
      rvol_persistence:{rvol_1m:rv1,rvol_5m:rv5,rvol_15m:rv15,quote_rvol_5m:qrv5},
      volatility:{bb,atr:atrx},
      pressure,
      indicators:{vwap_distance_pct:vwapDistance,adx:adxv,macd:mac,rsi_1h:rsi1h,obv_slope:obv},
      mtf_alignment:mtf,
      market_regime:market,
      historical_orderbook_available:!historicalReplay&&liq.available,
      historical_followthrough:historicalFollowThrough
    },
    strategy_evidence:{
      pre_breakout_fingerprint:{
        compression_score:compressionExpansion,
        acceleration_score:volumeAccel,
        participation_score:rvolPersistence,
        pressure_score:pressureScoreValue,
        structure_score:hl.score,
        breakout_score:breakout,
        relative_strength_score:market.score,
        relative_strength_vs_btc_pct:relativeStrengthBtcPct,
        relative_strength_vs_market_pct:preExpansion.relative_strength_vs_market_pct,
        market_regime_label:market.label,
        resistance_distance_atr:resistanceDistanceAtr,
        volume_participation_trend:volumeTrend,
        trade_participation_trend:tradeTrend,
        orderbook_score:orderbookScore,
        historical_followthrough_score:historicalScore,
        historical_followthrough_samples:historicalFollowThrough.samples
      },
      existing_radar_overlap:{
        radar1_early_move:'CAPABILITY_POSSIBLE',
        radar2_strong_move:'LATE_STAGE_ONLY',
        radar3_rotation:'RELATIVE_STRENGTH_DEPENDENT',
        radar4_absorption:'ORDERBOOK_DEPENDENT',
        radar5_kahir:'SELF_BASELINE_DEPENDENT',
        radar6_doomsday:'IGNITION_DEPENDENT',
        radar7_professor:'NEWS/PUBLIC_CLAIM_DEPENDENT'
      }
    },
    market_regime:market,
    gates:{
      score_allowed:Boolean(earlyScore!=null),
      data_gate:gate,
      liquidity_gate:historicalReplay?{allowed:null,reason:'HISTORICAL_ORDERBOOK_UNAVAILABLE'}:{allowed:liq.available&&Number(liqQuality)>=cfg.minLiquidityQuality&&Number(liq.spread_bps)<=cfg.maxSpreadBps,reason:liq.available?'OK':'ORDERBOOK_UNAVAILABLE'},
      anti_chase:{allowed:!extended&&!highRisk&&dailyMovePct!==null,extended,hard_extended_24h:dailyMovePct===null?null:Math.abs(dailyMovePct)>=cfg.hardExtended24hMovePct},
      freshness_data_quality:gate.valid
    },
    risk_flags:[...new Set(riskFlags)],
    reason_codes:[...new Set([
      ...reasons,
      ...gate.issues,
      dailyMovePct===null?'TICKER_24H_CHANGE_UNKNOWN':null,
      extended?'ALREADY_EXTENDED':null,
      highRisk?'HIGH_RISK_PUMP':null,
      dumpRisk?'HIGH_RISK_DUMP':null,
      historicalReplay?'HISTORICAL_ORDERBOOK_UNAVAILABLE':null,
      activityShock.detected?'ACTIVITY_SHOCK_WATCH_ONLY':null,
      br5.broken&&!continuation.confirmed?'CONTINUATION_NOT_CONFIRMED':null
    ].filter(Boolean))],
    invalidation:[
      'CLOSED_CANDLES_ONLY',
      'STALE_DATA_INVALID',
      'FUTURE_DATA_INVALID',
      'GAPS_INVALID',
      'LIQUIDITY_GATE_REQUIRED_LIVE',
      'WIDE_SPREAD_INVALID',
      extended?'ALREADY_EXTENDED':'NOT_YET_EXTENDED'
    ],
    estimated_lead_time:'UNKNOWN',
    source:historicalReplay?'Binance Public REST historical klines (order-book history unavailable)':'Binance Public REST',
    closed_candles_only:true,
    paper_trading:true,
    real_order_execution:false,
    confidence_score:'UNKNOWN'
  };
}

function fastCandidateScore(row,fast,cfg){
  const move=absolute24hMove(row);
  const quiet=move===null?35:clamp(100-move*5);
  const instant=clamp(50+Number(fast.price_change_pct||0)*180);
  const accel=clamp(50+Number(fast.price_acceleration_pct||0)*260);
  const vol=Number(fast.volume_accel_ratio);const trades=Number(fast.trade_accel_ratio);
  const activity=clamp(Number.isFinite(vol)?50+(vol-1)*35:50,0,100);
  const tradeActivity=Number.isFinite(trades)?clamp(50+(trades-1)*30):50;
  return instant*.27+accel*.25+activity*.18+tradeActivity*.12+quiet*.12+
    clamp(50+Math.log10(Math.max(1,Number(row.quoteVolume24h)/cfg.minQuoteVolume24h))*22)*.06;
}

/**
 * Select at most a few under-floor symbols for a confirming Micro scan when
 * recent ticker deltas show a strong positive price/activity shock. This is a
 * watch-only capacity bypass; it does not change eligibility or alert rules.
 */
/**
 * Ensure a journey row has an object at radar_scores.RADAR_8 before any stage
 * writes a per-radar score. Under-floor WATCH rows are deliberately non-eligible
 * for the regular universe lane, so their initial value may still be ".INCOMPLETE".
 */
export function ensureRadar8ScoreContainer(entry,fastScore=INCOMPLETE){
  if(!entry||typeof entry!=='object')return null;
  if(!entry.radar_scores||typeof entry.radar_scores!=='object'||Array.isArray(entry.radar_scores)){
    entry.radar_scores={};
  }
  let scores=entry.radar_scores.RADAR_8;
  if(!scores||typeof scores!=='object'||Array.isArray(scores)){
    scores={
      fast_score:hasFiniteNumber(fastScore)?Number(fastScore):INCOMPLETE,
      micro_score:INCOMPLETE,deep_score:INCOMPLETE,final_score:INCOMPLETE
    };
    entry.radar_scores.RADAR_8=scores;
  }else{
    if(!Object.prototype.hasOwnProperty.call(scores,'fast_score'))
      scores.fast_score=hasFiniteNumber(fastScore)?Number(fastScore):INCOMPLETE;
    if(!Object.prototype.hasOwnProperty.call(scores,'micro_score'))scores.micro_score=INCOMPLETE;
    if(!Object.prototype.hasOwnProperty.call(scores,'deep_score'))scores.deep_score=INCOMPLETE;
    if(!Object.prototype.hasOwnProperty.call(scores,'final_score'))scores.final_score=INCOMPLETE;
  }
  return scores;
}

/**
 * Early-flow watch-only qualification. It requires a warmed ticker baseline,
 * observed flow expansion, fresh closed-candle Micro evidence and current data
 * quality. It never grants public buy/entry eligibility.
 */
export function isConfirmedEarlyFlowWatchCandidate({
  row={},fast={},microFingerprint={},decisionBand=null,dataQuality=null,dataStale=false,
  closedCandleCloseTime=null,microDataValidated=false
}={},config={}){
  if(config.earlyFlowWatchEnabled===false||!isFastEarlyWatchCandidate(row,fast,config))return false;
  if(!hasFiniteNumber(closedCandleCloseTime)||Number(closedCandleCloseTime)<=0)return false;
  if(microFingerprint?.closed_candles_only!==true||
    !hasFiniteNumber(microFingerprint?.score)||
    Number(microFingerprint.score)<Number(config.earlyFlowWatchMinScore??58)||
    !hasFiniteNumber(microFingerprint?.confirmation_count)||
    Number(microFingerprint.confirmation_count)<Number(config.earlyFlowWatchMinConfirmations??3))return false;
  if(dataStale===true)return false;
  if(microDataValidated!==true&&(!hasFiniteNumber(dataQuality)||Number(dataQuality)<Number(config.minDataQuality??70)))return false;
  const move=absolute24hMove(row);
  if(move===null||move>=Number(config.hardExtended24hMovePct??18))return false;
  const stage=String(decisionBand||microFingerprint.stage||'').trim().toUpperCase();
  if(['DATA_INSUFFICIENT','WARMING_UP','INCOMPLETE','ANTI_CHASE','ALREADY_EXTENDED','HIGH_RISK_PUMP'].includes(stage))return false;
  const m=microFingerprint.metrics||{};
  const volume=Math.max(hasFiniteNumber(m.rvol_1m)?Number(m.rvol_1m):0,
    hasFiniteNumber(m.rvol_5m)?Number(m.rvol_5m):0);
  const trades=Math.max(hasFiniteNumber(m.trade_rvol_1m)?Number(m.trade_rvol_1m):0,
    hasFiniteNumber(m.trade_rvol_5m)?Number(m.trade_rvol_5m):0);
  const taker=hasFiniteNumber(m.taker_buy_ratio)?Number(m.taker_buy_ratio):0;
  const acceleration=Math.max(hasFiniteNumber(m.acceleration_1m_pct)?Number(m.acceleration_1m_pct):-Infinity,
    hasFiniteNumber(m.acceleration_5m_pct)?Number(m.acceleration_5m_pct):-Infinity);
  const recentReturn=Math.max(hasFiniteNumber(m.return_1m)?Number(m.return_1m):-Infinity,
    hasFiniteNumber(m.return_5m)?Number(m.return_5m):-Infinity);
  const participation=volume>=Number(config.lowLiquidityBurstDeepMinRvol??1.20)||
    trades>=Number(config.lowLiquidityBurstDeepMinTradeRvol??1.15)||
    (taker>=Number(config.lowLiquidityBurstDeepMinTakerBuyRatio??0.54)&&(volume>=1||trades>=1));
  return participation&&(acceleration>0||recentReturn>0);
}

/**
 * Build a watch-only candidate from a successful Micro scan without waiting for
 * one of the four Deep slots. The Micro fingerprint only reaches a usable stage
 * after the closed 1m/5m series and BTC reference passed the scanner's validators.
 */
export function buildMicroEarlyFlowWatchCandidate(micro,now=Date.now(),config=EARLY_EXPANSION_RADAR_DEFAULTS){
  const row=micro?.row||{},fast=micro?.fast||{},fp=micro?.micro_fingerprint||{};
  const symbol=String(row?.symbol||'').trim().toUpperCase();
  if(!symbol||micro?.failed===true||fp?.eligible===true)return null;
  const lastOne=closed(micro?.oneMinute,Number(now)).at(-1)||null;
  const lastFive=closed(micro?.fiveMinute,Number(now)).at(-1)||null;
  const closeTime=hasFiniteNumber(lastOne?.closeTime)?Number(lastOne.closeTime):
    hasFiniteNumber(lastFive?.closeTime)?Number(lastFive.closeTime):null;
  if(!isConfirmedEarlyFlowWatchCandidate({
    row,fast,microFingerprint:fp,decisionBand:fp?.stage,
    dataQuality:null,dataStale:false,closedCandleCloseTime:closeTime,microDataValidated:true
  },config))return null;
  const m=fp.metrics||{};
  return {
    symbol,last_price:hasFiniteNumber(row.lastPrice)?Number(row.lastPrice):null,
    price_change_24h:hasFiniteNumber(row.priceChange24h)?Number(row.priceChange24h):null,
    data_quality:null,data_stale:false,
    // microScan exposes a source list for its 1m and 5m series. Push validation
    // expects one canonical trusted source, so do not stringify the array (which
    // would make a valid Binance source fail the trust check).
    source:(Array.isArray(micro?.source)?micro.source:[micro?.source])
      .map(canonicalMicroMarketSource)
      .find(Boolean) || 'UNKNOWN_MARKET_SOURCE',
    quote_volume_24h:hasFiniteNumber(row?.quoteVolume24h)?Number(row.quoteVolume24h):null,
    // Micro candle data has been validated, but actual order-book depth is not queried at this stage.
    micro_data_validated:true,
    low_liquidity_burst_bypass:row._low_liquidity_burst_bypass===true,
    micro_fingerprint_score:hasFiniteNumber(fp.score)?Number(fp.score):null,
    risk_flags:[...(fp.risk_flags||[])],
    reason_codes:[...(fp.reason_codes||fp.reasons||[])],
    early_flow_watch:true,
    early_flow_watch_evidence:{
      closed_candle_close_time:closeTime,
      observed_ticker_at:hasFiniteNumber(fast.at)?Number(fast.at):null,
      fast_price_change_pct:hasFiniteNumber(fast.price_change_pct)?Number(fast.price_change_pct):null,
      fast_price_acceleration_pct:hasFiniteNumber(fast.price_acceleration_pct)?Number(fast.price_acceleration_pct):null,
      volume_accel_ratio:hasFiniteNumber(fast.volume_accel_ratio)?Number(fast.volume_accel_ratio):null,
      trade_accel_ratio:hasFiniteNumber(fast.trade_accel_ratio)?Number(fast.trade_accel_ratio):null,
      quote_volume_delta:hasFiniteNumber(fast.volume_delta_quote)?Number(fast.volume_delta_quote):null,
      trade_delta:hasFiniteNumber(fast.trade_delta)?Number(fast.trade_delta):null,
      micro_score:hasFiniteNumber(fp.score)?Number(fp.score):null,
      confirmation_count:hasFiniteNumber(fp.confirmation_count)?Number(fp.confirmation_count):null,
      rvol_1m:hasFiniteNumber(m.rvol_1m)?Number(m.rvol_1m):null,
      rvol_5m:hasFiniteNumber(m.rvol_5m)?Number(m.rvol_5m):null,
      trade_rvol_1m:hasFiniteNumber(m.trade_rvol_1m)?Number(m.trade_rvol_1m):null,
      trade_rvol_5m:hasFiniteNumber(m.trade_rvol_5m)?Number(m.trade_rvol_5m):null,
      acceleration_1m_pct:hasFiniteNumber(m.acceleration_1m_pct)?Number(m.acceleration_1m_pct):null,
      acceleration_5m_pct:hasFiniteNumber(m.acceleration_5m_pct)?Number(m.acceleration_5m_pct):null,
      return_1m:hasFiniteNumber(m.return_1m)?Number(m.return_1m):null,
      return_5m:hasFiniteNumber(m.return_5m)?Number(m.return_5m):null,
      closed_candles_only:true
    }
  };
}

export function selectUnderfloorFastShockCandidates({
  rows=[],fastBySymbol=new Map(),pendingUntilBySymbol=new Map(),now=Date.now(),
  minQuoteVolume24h=750000,minQuoteVolumeRatio=0.000001,limit=4,config={},lastMicroScannedAt=()=>null
}={}){
  const floor=Number(minQuoteVolume24h);
  if(!(Number.isFinite(floor)&&floor>0))return [];
  const ratio=Math.max(0,Math.min(0.99,Number(minQuoteVolumeRatio)||0));
  const minimum=floor*ratio,at=Number(now);
  const count=Math.max(0,Math.min(5,Math.trunc(Number(limit)||0)));
  if(!Number.isFinite(at)||count===0)return [];
  const fastMap=fastBySymbol instanceof Map?fastBySymbol:new Map();
  const pendingMap=pendingUntilBySymbol instanceof Map?pendingUntilBySymbol:new Map();
  const cfg={...EARLY_EXPANSION_RADAR_DEFAULTS,...config,minQuoteVolume24h:floor};
  const lastScanAt=row=>{
    try{
      const value=lastMicroScannedAt(String(row?.symbol||'').trim().toUpperCase());
      return value===null||value===undefined||value===''?null:(Number.isFinite(Number(value))?Number(value):null);
    }catch{return null;}
  };
  return (Array.isArray(rows)?rows:[]).filter(row=>{
    const symbol=String(row?.symbol||'').trim().toUpperCase();
    const quoteVolume=Number(row?.quoteVolume24h);
    const fast=fastMap.get(symbol)||{};
    return symbol.endsWith('USDT')&&symbol.length>4&&isDirectionalCandidateSymbol(symbol)&&
      Number.isFinite(quoteVolume)&&quoteVolume>=minimum&&quoteVolume<floor&&
      Number(pendingMap.get(symbol)||0)>at&&(
        isFastActivityShockCandidate(row,fast,cfg)||isFastEarlyWatchCandidate(row,fast,cfg));
  }).sort((a,b)=>{
    // Never-scanned/oldest-scanned candidates go first so repeated hot symbols cannot
    // monopolize the tiny under-floor lane; fast anomaly score breaks equal-age ties.
    const scanA=lastScanAt(a),scanB=lastScanAt(b);
    if(scanA===null&&scanB!==null)return -1;
    if(scanB===null&&scanA!==null)return 1;
    if(scanA!==null&&scanB!==null&&scanA!==scanB)return scanA-scanB;
    const scoreB=fastCandidateScore(b,fastMap.get(String(b?.symbol||'').toUpperCase())||{},cfg);
    const scoreA=fastCandidateScore(a,fastMap.get(String(a?.symbol||'').toUpperCase())||{},cfg);
    return scoreB-scoreA||String(a?.symbol||'').localeCompare(String(b?.symbol||''));
  }).slice(0,count).map(row=>({...row,_low_liquidity_burst_bypass:true}));
}

function quietCandidateScore(row,fast,cfg){
  const move=absolute24hMove(row);
  if(move===null||!hasFiniteNumber(row?.lastPrice)||Number(row.lastPrice)<=0||
    !hasFiniteNumber(row?.quoteVolume24h)||Number(row.quoteVolume24h)<Number(cfg.minQuoteVolume24h||0))return null;
  const quiet=clamp(100-move*7);
  const volume=hasFiniteNumber(fast?.volume_accel_ratio)?Number(fast.volume_accel_ratio):1;
  const activity=clamp(50+Math.max(0,volume-1)*35);
  const change=hasFiniteNumber(fast?.price_change_pct)?Number(fast.price_change_pct):0;
  return quiet*.55+activity*.25+clamp(80-Math.abs(change)*40)*.20;
}
function isQuietEarlyCandidate(row,fast,cfg){
  const move=absolute24hMove(row);
  if(move===null||move>Number(cfg.maxQuiet24hMovePct??8)||quietCandidateScore(row,fast,cfg)===null)return false;
  const volume=hasFiniteNumber(fast?.volume_accel_ratio)?Number(fast.volume_accel_ratio):null;
  const trades=hasFiniteNumber(fast?.trade_accel_ratio)?Number(fast.trade_accel_ratio):null;
  const acceleration=hasFiniteNumber(fast?.price_acceleration_pct)?Number(fast.price_acceleration_pct):null;
  const shortMove=hasFiniteNumber(fast?.price_change_pct)?Number(fast.price_change_pct):null;
  return (volume!==null&&volume>=Number(cfg.quietMinParticipationRatio??1.12))||
    (trades!==null&&trades>=Number(cfg.quietMinParticipationRatio??1.12))||
    (acceleration!==null&&shortMove!==null&&acceleration>=Number(cfg.quietMinPriceAccelerationPct??0.03)&&shortMove>0);
}
function isExceptionalMicroCandidate(row,fast,cfg){
  const move=absolute24hMove(row);
  if(move===null||move>=Number(cfg.hardExtended24hMovePct||18))return false;
  const volume=hasFiniteNumber(fast?.volume_accel_ratio)?Number(fast.volume_accel_ratio):0;
  const trades=hasFiniteNumber(fast?.trade_accel_ratio)?Number(fast.trade_accel_ratio):0;
  const acceleration=hasFiniteNumber(fast?.price_acceleration_pct)?Number(fast.price_acceleration_pct):0;
  const shortMove=hasFiniteNumber(fast?.price_change_pct)?Number(fast.price_change_pct):0;
  return (volume>=Number(cfg.exceptionalVolumeAccelRatio??2.2)&&acceleration>=Number(cfg.exceptionalPriceAccelerationPct??0.15)&&shortMove>0)||
    (volume>=Number(cfg.exceptionalVolumeAccelRatio??2.2)&&trades>=Number(cfg.exceptionalTradeAccelRatio??1.8)&&acceleration>0)||
    (move>=Number(cfg.rotationBypassMin24hMovePct??4)&&volume>=1.6&&trades>=1.4);
}
function quietDeepRank(item,cfg){
  const row=item?.row,move=absolute24hMove(row),fp=item?.micro_fingerprint;
  if(move===null||move>Number(cfg.maxQuiet24hMovePct??8)||!fp||!hasFiniteNumber(fp.score))return null;
  const m=fp.metrics||{},c=fp.category_scores||{};
  const rv1=hasFiniteNumber(m.rvol_1m)?Number(m.rvol_1m):null;
  const rv5=hasFiniteNumber(m.rvol_5m)?Number(m.rvol_5m):null;
  const tr1=hasFiniteNumber(m.trade_rvol_1m)?Number(m.trade_rvol_1m):null;
  const participation=Math.max(
    hasFiniteNumber(c.participation)?Number(c.participation):0,
    hasFiniteNumber(c.tradeParticipation)?Number(c.tradeParticipation):0,
    rv1!==null?clamp(50+Math.max(0,rv1-1)*18):0,
    rv5!==null?clamp(50+Math.max(0,rv5-1)*12):0,
    tr1!==null?clamp(50+Math.max(0,tr1-1)*20):0
  );
  const structure=Math.max(hasFiniteNumber(c.structure)?Number(c.structure):0,
    hasFiniteNumber(m.higher_low_count)?Number(m.higher_low_count):0);
  const bb=hasFiniteNumber(m.bb_ratio)?Number(m.bb_ratio):null;
  const range=hasFiniteNumber(m.range_compression_ratio)?Number(m.range_compression_ratio):null;
  const atr=hasFiniteNumber(m.atr_ratio)?Number(m.atr_ratio):null;
  const compression=Math.max(hasFiniteNumber(c.compression)?Number(c.compression):0,
    bb!==null&&bb<=.90?78:0,range!==null&&range<=.90?72:0,atr!==null&&atr<=.92?70:0);
  const resistance=hasFiniteNumber(m.resistance_distance_pct)?Number(m.resistance_distance_pct):null;
  const resistanceNear=resistance!==null&&resistance>=-5&&resistance<=1.5;
  if(participation<Number(cfg.quietDeepMinParticipationScore??58)||
    !(compression>=65||structure>=62||resistanceNear))return null;
  return (100-move*6)*.35+participation*.25+structure*.20+compression*.20;
}
function isQualifiedUnderfloorDeepWatch(item,cfg){
  const row=item?.row,fp=item?.micro_fingerprint,m=fp?.metrics||{};
  if(row?._low_liquidity_burst_bypass!==true||fp?.closed_candles_only!==true||
    !hasFiniteNumber(fp?.score)||Number(fp.score)<Number(cfg.lowLiquidityBurstDeepMinScore??58))return false;
  const move=absolute24hMove(row);
  if(move===null||move>=Number(cfg.hardExtended24hMovePct??18))return false;
  const stage=String(fp.stage||'').trim().toUpperCase();
  if(['DATA_INSUFFICIENT','WARMING_UP','INCOMPLETE','ANTI_CHASE'].includes(stage))return false;
  if(!hasFiniteNumber(fp.confirmation_count)||
    Number(fp.confirmation_count)<Number(cfg.lowLiquidityBurstDeepMinConfirmations??3))return false;
  const volume=Math.max(
    hasFiniteNumber(m.rvol_1m)?Number(m.rvol_1m):0,
    hasFiniteNumber(m.rvol_5m)?Number(m.rvol_5m):0
  );
  const trades=Math.max(
    hasFiniteNumber(m.trade_rvol_1m)?Number(m.trade_rvol_1m):0,
    hasFiniteNumber(m.trade_rvol_5m)?Number(m.trade_rvol_5m):0
  );
  const taker=hasFiniteNumber(m.taker_buy_ratio)?Number(m.taker_buy_ratio):0;
  const acceleration=Math.max(
    hasFiniteNumber(m.acceleration_1m_pct)?Number(m.acceleration_1m_pct):-Infinity,
    hasFiniteNumber(m.acceleration_5m_pct)?Number(m.acceleration_5m_pct):-Infinity
  );
  const recentReturn=Math.max(
    hasFiniteNumber(m.return_1m)?Number(m.return_1m):-Infinity,
    hasFiniteNumber(m.return_5m)?Number(m.return_5m):-Infinity
  );
  const participationConfirmed=volume>=Number(cfg.lowLiquidityBurstDeepMinRvol??1.20)||
    trades>=Number(cfg.lowLiquidityBurstDeepMinTradeRvol??1.15)||
    (taker>=Number(cfg.lowLiquidityBurstDeepMinTakerBuyRatio??0.54)&&(volume>=1||trades>=1));
  const momentumConfirmed=acceleration>0||recentReturn>0;
  return participationConfirmed&&momentumConfirmed;
}

function isExceptionalDeepCandidate(item,cfg){
  const move=absolute24hMove(item?.row),fp=item?.micro_fingerprint,m=fp?.metrics||{},c=fp?.category_scores||{};
  const fast=item?.fast||{};
  const cachedEvent=fast.market_wide_event_driven_breakout||fast.event_driven_breakout||null;
  // A moderate fast-flow anomaly earns Deep WATCH priority only after fresh closed-candle
  // Micro evidence confirms participation and upward momentum. This does not imply eligibility.
  const earlyStage=String(fp?.stage||'').trim().toUpperCase();
  const earlyVolume=Math.max(hasFiniteNumber(m.rvol_1m)?Number(m.rvol_1m):0,
    hasFiniteNumber(m.rvol_5m)?Number(m.rvol_5m):0);
  const earlyTrades=Math.max(hasFiniteNumber(m.trade_rvol_1m)?Number(m.trade_rvol_1m):0,
    hasFiniteNumber(m.trade_rvol_5m)?Number(m.trade_rvol_5m):0);
  const earlyTaker=hasFiniteNumber(m.taker_buy_ratio)?Number(m.taker_buy_ratio):0;
  const earlyAcceleration=Math.max(hasFiniteNumber(m.acceleration_1m_pct)?Number(m.acceleration_1m_pct):-Infinity,
    hasFiniteNumber(m.acceleration_5m_pct)?Number(m.acceleration_5m_pct):-Infinity);
  const earlyReturn=Math.max(hasFiniteNumber(m.return_1m)?Number(m.return_1m):-Infinity,
    hasFiniteNumber(m.return_5m)?Number(m.return_5m):-Infinity);
  if(move!==null&&move<Number(cfg.hardExtended24hMovePct??18)&&
    isFastEarlyWatchCandidate(item?.row,fast,cfg)&&fp?.closed_candles_only===true&&
    hasFiniteNumber(fp?.score)&&Number(fp.score)>=Number(cfg.fastEarlyWatchDeepMinScore??58)&&
    hasFiniteNumber(fp?.confirmation_count)&&Number(fp.confirmation_count)>=Number(cfg.fastEarlyWatchDeepMinConfirmations??3)&&
    !['DATA_INSUFFICIENT','WARMING_UP','INCOMPLETE','ANTI_CHASE','ALREADY_EXTENDED'].includes(earlyStage)&&
    (earlyVolume>=Number(cfg.lowLiquidityBurstDeepMinRvol??1.20)||
      earlyTrades>=Number(cfg.lowLiquidityBurstDeepMinTradeRvol??1.15)||
      (earlyTaker>=Number(cfg.lowLiquidityBurstDeepMinTakerBuyRatio??0.54)&&(earlyVolume>=1||earlyTrades>=1)))&&
    (earlyAcceleration>0||earlyReturn>0))return true;
  const fastMove=hasFiniteNumber(fast.price_change_pct)?Number(fast.price_change_pct):null;
  const fastAcceleration=hasFiniteNumber(fast.price_acceleration_pct)?Number(fast.price_acceleration_pct):null;
  const fastVolume=hasFiniteNumber(fast.volume_accel_ratio)?Number(fast.volume_accel_ratio):0;
  const fastTrades=hasFiniteNumber(fast.trade_accel_ratio)?Number(fast.trade_accel_ratio):0;
  // Market-wide event evidence and high-confidence short-term bursts get Deep
  // confirmation priority before the daily anti-chase gate. This is observation
  // priority only; final alert eligibility still rejects already-extended prices.
  if(cachedEvent?.detected===true&&cachedEvent?.stage==='EVENT_DRIVEN_BREAKOUT')return true;
  if(fastVolume>=Number(cfg.exceptionalVolumeAccelRatio??2.2)&&fastAcceleration>=Number(cfg.exceptionalPriceAccelerationPct??.15)&&fastMove>0)return true;
  if(fastVolume>=Number(cfg.exceptionalVolumeAccelRatio??2.2)&&fastTrades>=Number(cfg.exceptionalTradeAccelRatio??1.8)&&fastAcceleration>0&&fastMove>0)return true;
  if(fp?.activity_shock?.detected===true)return true;
  if(move===null||move>=Number(cfg.hardExtended24hMovePct||18))return false;
  const volume=Math.max(hasFiniteNumber(m.rvol_1m)?Number(m.rvol_1m):0,hasFiniteNumber(m.rvol_5m)?Number(m.rvol_5m):0);
  const trades=Math.max(hasFiniteNumber(m.trade_rvol_1m)?Number(m.trade_rvol_1m):0,hasFiniteNumber(m.trade_rvol_5m)?Number(m.trade_rvol_5m):0);
  const acceleration=Math.max(hasFiniteNumber(m.acceleration_1m_pct)?Number(m.acceleration_1m_pct):-999,hasFiniteNumber(m.acceleration_5m_pct)?Number(m.acceleration_5m_pct):-999);
  const pressure=hasFiniteNumber(m.taker_buy_ratio)?Number(m.taker_buy_ratio):0;
  const structure=Math.max(hasFiniteNumber(c.structure)?Number(c.structure):0,hasFiniteNumber(m.higher_low_count)?Number(m.higher_low_count):0);
  return (volume>=Number(cfg.exceptionalVolumeAccelRatio??2.2)&&(acceleration>=Number(cfg.exceptionalPriceAccelerationPct??.15)||pressure>=.58||structure>=72))||
    (trades>=Number(cfg.exceptionalTradeAccelRatio??1.8)&&(acceleration>0||pressure>=.58));
}
function deepBurstPriority(item,now=Date.now()){
  const fp=item?.micro_fingerprint||{},m=fp.metrics||{},fast=item?.fast||{};
  const shockCandidates=[fp.activity_shock,fast.market_wide_event_driven_breakout,fast.event_driven_breakout]
    .filter(x=>x&&typeof x==='object'&&(x.detected===true||
      String(x.stage||'').toUpperCase()==='EVENT_DRIVEN_BREAKOUT'));
  // Prefer the strongest stage before score/freshness so a generic shock field
  // cannot hide a separately detected market-wide breakout event.
  shockCandidates.sort((a,b)=>{
    const eventRank=x=>String(x?.stage||'').toUpperCase()==='EVENT_DRIVEN_BREAKOUT'?2:1;
    const score=x=>hasFiniteNumber(x?.score)?Number(x.score):0;
    const at=x=>Number(x?.detected_candle_close_time??x?.detected_at??x?.timestamp)||0;
    return eventRank(b)-eventRank(a)||score(b)-score(a)||at(b)-at(a);
  });
  const shock=shockCandidates[0]||null;
  const maxPositive=(...values)=>Math.max(0,...values.map(value=>hasFiniteNumber(value)?Number(value):0));
  const eventScore=shock&&hasFiniteNumber(shock.score)?clamp(shock.score,0,100):0;
  const volume=maxPositive(fast.volume_accel_ratio,m.rvol_1m,m.rvol_5m,shock?.metrics?.volume_shock_ratio);
  const trades=maxPositive(fast.trade_accel_ratio,m.trade_rvol_1m,m.trade_rvol_5m,shock?.metrics?.trade_shock_ratio);
  const acceleration=maxPositive(fast.price_acceleration_pct,m.acceleration_1m_pct,m.acceleration_5m_pct);
  const shortMove=maxPositive(fast.price_change_pct,m.return_1m,m.return_5m);
  const eventAt=Number(shock?.detected_candle_close_time??shock?.detected_at??shock?.timestamp);
  const ageMs=Number.isFinite(eventAt)&&eventAt>0?Math.max(0,Number(now)-eventAt):null;
  // Fresh confirmed events gain a bounded bonus; old events still retain their evidence score.
  const freshnessBonus=ageMs===null?0:20*Math.max(0,1-ageMs/(10*60*1000));
  return (shock?100:0)+eventScore*.5+Math.min(volume,8)*2+Math.min(trades,8)*2+
    Math.min(acceleration,1)*10+Math.min(shortMove,2)*2+freshnessBonus;
}
function selectionSymbol(item){return String(item?.symbol??item?.row?.symbol??'').trim().toUpperCase();}
function takeUniqueLane(selected,seen,pool,count,lane){
  const limit=Math.max(0,Math.trunc(Number(count)||0));
  if(limit===0)return 0;
  let added=0;
  for(const item of pool||[]){
    const symbol=selectionSymbol(item);
    if(!symbol||seen.has(symbol))continue;
    seen.add(symbol);selected.push({...item,_selection_lane:lane});added++;
    if(added>=limit)break;
  }
  return added;
}
function trimCycleMemory(map,maxSize=5000){
  if(map.size<=maxSize)return;
  const oldest=[...map.entries()].sort((a,b)=>a[1]-b[1]);
  for(let i=0;i<oldest.length-maxSize;i++)map.delete(oldest[i][0]);
}

export function pruneInactiveSymbolStateMap(map,activeSymbols,{stageQualifiedKeys=false}={}){
  if(!(map instanceof Map))return 0;
  const active=activeSymbols instanceof Set?activeSymbols:new Set(activeSymbols||[]);
  let removed=0;
  for(const key of map.keys()){
    const normalized=String(key);
    const separator=stageQualifiedKeys?normalized.indexOf(':'):-1;
    const symbol=separator>=0?normalized.slice(separator+1):normalized;
    if(!active.has(symbol)){map.delete(key);removed++;}
  }
  return removed;
}

function sourceList(values){return [...new Set(values.flatMap(v=>Array.isArray(v)?v:[v]).filter(Boolean))];}

function alertEligible(candidate,cfg){
  const band=candidate.decision_band;
  return Number.isFinite(candidate.early_expansion_score)&&
    candidate.early_expansion_score>=cfg.minAlertScore&&
    (band==='PRE_EXPANSION'||band==='BREAKOUT_DEVELOPING')&&
    candidate.data_quality>=cfg.minDataQuality&&
    !candidate.data_stale&&
    candidate.risk_flags.every(x=>!['ALREADY_EXTENDED','HIGH_RISK_PUMP','WIDE_SPREAD','RECENT_FAKEOUT','CONTINUATION_NOT_CONFIRMED'].includes(x));
}

export function isEarlyExpansionCandidateAlertEligible(candidate,cfg=EARLY_EXPANSION_RADAR_DEFAULTS){
  return alertEligible(candidate,cfg)&&candidate?.micro_fingerprint?.eligible===true&&
    candidate?.low_liquidity_burst_bypass!==true;
}

export function buildEarlyExpansionAlert(candidate,now=Date.now()){
  const band=candidate.decision_band;
  return decorateRadarAlert({
    id:'EARLY_EXPANSION:'+candidate.symbol+':'+now,
    event:'EARLY_EXPANSION_RADAR',
    radar:'EARLY_EXPANSION_RADAR',
    radar_name:'Radar 8 — البرق',
    symbol:String(candidate.symbol).toUpperCase(),
    market:'SPOT',
    direction:'UP_BIAS',
    price:finite(candidate.last_price??candidate.lastPrice,null),
    price_change_24h:finite(candidate.price_change_24h??candidate.priceChange24h,null),
    opportunity_score:finite(candidate.early_expansion_score,null),
    early_expansion_score:finite(candidate.early_expansion_score,null),
    potential_label:band,
    decision_band:band,
    pre_expansion_fingerprint:candidate.pre_expansion_fingerprint??null,
    metrics:candidate.metrics??{},
    price_change_windows:candidate.metrics,
    volume_metrics:{
      rvol_1m:candidate.metrics?.rvol_1m,
      rvol_5m:candidate.metrics?.rvol_5m,
      rvol_15m:candidate.metrics?.rvol_15m,
      quote_rvol_5m:candidate.metrics?.quote_rvol_5m,
      fast_volume_acceleration:candidate.trigger_evidence?.fast_scan?.volume_accel_ratio
    },
    liquidity_metrics:{
      liquidity_quality:candidate.liquidity_quality,
      spread_bps:candidate.metrics?.spread_bps,
      orderbook_imbalance:candidate.metrics?.orderbook_imbalance,
      depth_notional:candidate.metrics?.depth_notional
    },
    structure_metrics:candidate.structure_metrics,
    strategy_evidence:candidate.strategy_evidence,
    activity_shock:candidate.activity_shock??null,
    trigger_evidence:candidate.trigger_evidence,
    risk_flags:candidate.risk_flags,
    reason_codes:candidate.reason_codes,
    invalidation:candidate.invalidation,
    estimated_lead_time:candidate.estimated_lead_time||'UNKNOWN',
    data_quality:candidate.data_quality,
    liquidity_quality:candidate.liquidity_quality,
    data_stale:candidate.data_stale,
    // The deep evidence was built from validated closed candles. Keep the exact
    // 1m/5m close timestamp from the micro scan for the watch-only push freshness gate.
    detected_candle_close_time:hasFiniteNumber(candidate.detected_candle_close_time)?Number(candidate.detected_candle_close_time):null,
    closed_candles_only:candidate.closed_candles_only===true,
    source:candidate.source,
    coverage:candidate.coverage,
    paper_trading:true,
    real_order_execution:false,
    confidence_score:'UNKNOWN',
    detected_at:now,
    processed_at:now,
    disclaimer:'Radar 8 — البرق يكتشف تراكم أدلة قابلة للقياس قبل/أثناء التوسع؛ لا يتنبأ بيقين ولا يضمن استمرار الحركة، والإشارات ورقية فقط.'
  },'Radar 8 — البرق');
}


export function buildActivityShockWatchAlert(candidate,now=Date.now()){
  const shock=candidate?.activity_shock||{};
  const closeTime=Number(shock.detected_candle_close_time)||now;
  const symbol=String(candidate?.symbol||'').toUpperCase();
  return decorateRadarAlert({
    id:'RADAR8_ACTIVITY_SHOCK:'+symbol+':'+closeTime,
    event:'ACTIVITY_SHOCK_WATCH_ONLY',
    radar:'EARLY_EXPANSION_RADAR',
    radar_name:'Radar 8 — البرق',
    symbol,market:'SPOT',direction:'UP_BIAS',
    price:hasFiniteNumber(candidate?.last_price??candidate?.lastPrice)?Number(candidate?.last_price??candidate?.lastPrice):null,
    price_change_24h:hasFiniteNumber(candidate?.price_change_24h??candidate?.priceChange24h)?Number(candidate?.price_change_24h??candidate?.priceChange24h):null,
    opportunity_score:null,early_expansion_score:null,
    potential_label:shock.stage||'ACTIVITY_SHOCK',
    decision_band:'WATCH_EARLY',
    activity_shock:shock,
    risk_flags:[...new Set([...(candidate?.risk_flags||[]),'ACTIVITY_SHOCK_WATCH_ONLY',shock.extended?'ALREADY_EXTENDED':null].filter(Boolean))],
    reason_codes:[...(shock.reasons||[]),'MONITOR_ONLY_NOT_ENTRY'],
    data_quality:finite(candidate?.data_quality,0),
    liquidity_quality:finite(candidate?.liquidity_quality_live??candidate?.liquidity_quality,null),
    data_stale:Boolean(candidate?.data_stale),
    source:candidate?.source||'Binance Public REST',
    detected_at:now,processed_at:now,detected_candle_close_time:closeTime,
    paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',
    closed_candles_only:true,watch_only:true,entry_eligible:false,
    disclaimer:'تنبيه رصد فقط: انكشاف قفزة مؤكدة بالحجم وعدد الصفقات على شمعة مغلقة. ليس توصية شراء ولا إثباتًا لخبر أو تجميع حيتان. إذا كانت الحركة ممتدة فالمطلوب مراقبة المخاطر لا مطاردة السعر.'
  },'Radar 8 — البرق');
}

/**
 * A separate feed item for early-flow monitoring, never an actionable/buy signal.
 */
export function buildEarlyFlowWatchAlert(candidate,now=Date.now()){
  const symbol=String(candidate?.symbol||'').trim().toUpperCase();
  const evidence=candidate?.early_flow_watch_evidence||{};
  const closeTime=hasFiniteNumber(evidence.closed_candle_close_time)?Number(evidence.closed_candle_close_time):Number(now);
  const lowLiquidity=candidate?.low_liquidity_burst_bypass===true;
  return decorateRadarAlert({
    id:'RADAR8_EARLY_FLOW_WATCH:'+symbol+':'+closeTime,
    event:'EARLY_FLOW_WATCH_ONLY',
    radar:'EARLY_EXPANSION_RADAR',
    radar_name:'Radar 8 — البرق',
    symbol,market:'SPOT',direction:'UP_BIAS',
    price:hasFiniteNumber(candidate?.last_price)?Number(candidate.last_price):null,
    price_change_24h:hasFiniteNumber(candidate?.price_change_24h)?Number(candidate.price_change_24h):null,
    opportunity_score:null,early_expansion_score:null,
    potential_label:'EARLY_FLOW_WATCH_ONLY',decision_band:'WATCH_EARLY',
    early_flow_watch_evidence:evidence,
    micro_fingerprint_score:hasFiniteNumber(candidate?.micro_fingerprint_score)?Number(candidate.micro_fingerprint_score):null,
    low_liquidity_burst_bypass:lowLiquidity,
    quote_volume_24h:hasFiniteNumber(candidate?.quote_volume_24h)?Number(candidate.quote_volume_24h):null,
    micro_data_validated:candidate?.micro_data_validated===true,
    liquidity_evidence_status:candidate?.micro_data_validated===true?'ORDER_BOOK_NOT_CHECKED_AT_MICRO_STAGE':'NOT_AVAILABLE',
    risk_flags:[...new Set([...(candidate?.risk_flags||[]),'EARLY_FLOW_WATCH_ONLY',lowLiquidity?'LOW_LIQUIDITY_WATCH_ONLY':null].filter(Boolean))],
    reason_codes:[...new Set([...(candidate?.reason_codes||[]),'FAST_RELATIVE_FLOW_EXPANSION','MICRO_CLOSED_CANDLE_CONFIRMATION','MONITOR_ONLY_NOT_ENTRY'])],
    data_quality:hasFiniteNumber(candidate?.data_quality)?Number(candidate.data_quality):null,
    liquidity_quality:hasFiniteNumber(candidate?.liquidity_quality_live??candidate?.liquidity_quality)
      ?Number(candidate.liquidity_quality_live??candidate.liquidity_quality):null,
    data_stale:Boolean(candidate?.data_stale),
    source:candidate?.source||'Binance Public REST',
    detected_at:now,processed_at:now,detected_candle_close_time:closeTime,
    paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',
    closed_candles_only:true,watch_only:true,entry_eligible:false,
    notification_status:'WATCH_ONLY_FEED_RECORDED_DELIVERY_UNCONFIRMED',
    disclaimer:'تنبيه مراقبة مبكرة مبني على تدفق تداول مرصود وشموع مغلقة؛ ليس توصية شراء ولا أمر تنفيذ. قد يفشل الزخم أو تكون السيولة ضعيفة؛ تحقق من السبريد والسيولة قبل أي قرار.'
  },'Radar 8 — البرق');
}

export function buildQuietBaseWatchAlert(candidate,now=Date.now()){
  const symbol=String(candidate?.symbol||'').trim().toUpperCase();
  const fingerprint=candidate?.pre_expansion_fingerprint?.quiet_base_pre_expansion||
    candidate?.quiet_base_pre_expansion||{};
  const closeTime=hasFiniteNumber(fingerprint?.candle_close_time_ms)
    ?Number(fingerprint.candle_close_time_ms):Number(now);
  return decorateRadarAlert({
    id:'RADAR8_QUIET_BASE_WATCH:'+symbol+':'+closeTime,
    event:'QUIET_BASE_PRE_EXPANSION_WATCH_ONLY',
    radar:'EARLY_EXPANSION_RADAR',
    radar_name:'Radar 8 — البرق',
    symbol,market:'SPOT',direction:'UP_BIAS',
    price:hasFiniteNumber(candidate?.last_price)?Number(candidate.last_price):null,
    price_change_24h:hasFiniteNumber(candidate?.price_change_24h)?Number(candidate.price_change_24h):null,
    opportunity_score:null,early_expansion_score:null,
    potential_label:'QUIET_BASE_NEAR_MISS_BUY_FLOW_TRANSITION',
    decision_band:'WATCH_EARLY',
    quiet_base_pre_expansion:fingerprint,
    risk_flags:[...new Set([...(candidate?.risk_flags||[]),'QUIET_BASE_WATCH_ONLY'])],
    reason_codes:[...new Set([...(candidate?.reason_codes||[]),
      'QUIET_BASE_NEAR_MISS_BUY_FLOW_TRANSITION','MONITOR_ONLY_NOT_ENTRY'])],
    data_quality:hasFiniteNumber(candidate?.data_quality)?Number(candidate.data_quality):null,
    liquidity_quality:hasFiniteNumber(candidate?.liquidity_quality_live??candidate?.liquidity_quality)
      ?Number(candidate.liquidity_quality_live??candidate.liquidity_quality):null,
    data_stale:Boolean(candidate?.data_stale),
    source:candidate?.source||'Binance Public REST',
    detected_at:now,processed_at:now,detected_candle_close_time:closeTime,
    closed_candles_only:true,watch_only:true,entry_eligible:false,
    paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',
    disclaimer:'تنبيه مراقبة مبكرة فقط: قاعدة سعرية مضغوطة مع تحسن جزئي في تدفق التداول. لا يعني تأكيد اختراق أو توصية شراء، ويخضع لإعادة التحقق في الدورة التالية.'
  },'Radar 8 — البرق');
}

function symbolHash(symbol){
  let h=2166136261>>>0;
  for(const ch of String(symbol||'')){h^=ch.charCodeAt(0);h=Math.imul(h,16777619);}
  return h>>>0;
}
function microRvol(rows,n=20){
  if(rows.length<n+1)return null;
  const now=Number(rows.at(-1)?.volume),base=median(rows.slice(-n-1,-1).map(x=>Number(x.volume)));
  return Number.isFinite(now)&&Number.isFinite(base)&&base>0?now/base:null;
}
function microTradeRvol(rows,n=20){
  if(rows.length<n+1)return null;
  const now=Number(rows.at(-1)?.tradeCount),base=median(rows.slice(-n-1,-1).map(x=>Number(x.tradeCount)));
  return Number.isFinite(now)&&Number.isFinite(base)&&base>0?now/base:null;
}
function microRelativeStrength(m5,btc5){
  const a=returns(m5,1),b=returns(btc5,1);
  return Number.isFinite(a)&&Number.isFinite(b)?a-b:null;
}
function microTaker(rows,n=5){
  const a=rows.slice(-n);
  const vol=a.reduce((s,x)=>s+Math.max(0,Number(x.volume)||0),0);
  const buy=a.reduce((s,x)=>s+Math.max(0,Number(x.takerBuyBaseVolume)||0),0);
  const ratio=vol>0?buy/vol:null;
  const baseRows=rows.slice(-31,-n);
  const base=median(baseRows.map(x=>{const v=Number(x.volume),b=Number(x.takerBuyBaseVolume);return v>0?b/v:null;}).filter(Number.isFinite));
  return {ratio,delta:Number.isFinite(ratio)&&Number.isFinite(base)?ratio-base:null};
}
function microSeriesIssues(raw,tf,now,cfg){
  const a=Array.isArray(raw)?raw:[];
  const issues=[...futureIssues(a,now)];
  const rows=closed(a,now);
  if(!rows.length)issues.push('MISSING_CANDLES:'+tf);
  else{
    const v=validateSeries(rows,tf);if(!v.valid)issues.push(...v.issues);
    const limit=Number(cfg[`freshness${tf==='1m'?'1m':tf==='5m'?'5m':tf==='15m'?'15m':tf==='1h'?'1h':'4h'}Ms`]??900000);
    if(now-Number(rows.at(-1).closeTime)>limit)issues.push('STALE_DATA:'+tf);
  }
  return {rows,issues};
}
export function scoreMicroProfile(m){
  const participation=clamp(50+(Number.isFinite(m.rv1)?Math.max(0,m.rv1-1)*18:0)+(Number.isFinite(m.rv5)?Math.max(0,m.rv5-1)*12:0)+(Number.isFinite(m.tr1)?Math.max(0,m.tr1-1)*12:0));
  const tradeParticipation=clamp(50+(Number.isFinite(m.tr1)?Math.max(0,m.tr1-1)*20:0)+(Number.isFinite(m.tr5)?Math.max(0,m.tr5-1)*12:0));
  const structure=clamp(Math.max(Number(m.hlScore)||45,m.emaStack?92:m.emaReclaim?78:45));
  const resistance=Number.isFinite(m.resistanceDistance)?(m.breakoutBroken?96:m.resistanceDistance>=-1.5?94:m.resistanceDistance>=-3?82:m.resistanceDistance>=-6?66:42):45;
  const compression=Number.isFinite(m.bbRatio)?clamp(96-Math.max(0,m.bbRatio-.45)*70):45;
  const ema=m.emaStack?92:m.emaReclaim?78:45;
  const relative=Number.isFinite(m.relativeStrength)?clamp(50+m.relativeStrength*140):45;
  const vwapScore=Number.isFinite(m.vwapDistance)?clamp(50+m.vwapDistance*70+(Number.isFinite(m.r5)&&m.r5>0?12:0)):45;
  const pressure=Number.isFinite(m.takerRatio)?clamp(50+(m.takerRatio-.5)*260+(m.takerDelta||0)*350):45;
  const adxScore=Number.isFinite(m.adx)?clamp(m.adx*2.2):45;
  const acceptance=Number.isFinite(m.location)?clamp(m.location*1.05):45;
  const momentumTurn=clamp(50+(Number(m.accel5)||0)*40+(Number(m.accel1)||0)*80+(Number(m.rsiSlope)||0)*1.8+(Number(m.macSlope)||0)*35);
  const absorption=(
    ((Number.isFinite(m.rv1)&&m.rv1>=2)||(Number.isFinite(m.tr1)&&m.tr1>=2)||(Number.isFinite(m.rv5)&&m.rv5>=1.2)) &&
    Number.isFinite(m.r1)&&Math.abs(m.r1)<=1.2 &&
    Number.isFinite(m.takerRatio)&&m.takerRatio<.40 &&
    ((Number.isFinite(m.bbRatio)&&m.bbRatio<=.90)||(Number.isFinite(m.rangeRatio)&&m.rangeRatio<=.78)||Number.isFinite(m.resistanceDistance)&&m.resistanceDistance>=-2.5)
  );
  const reversalAccumulation=pressure>=72&&resistance>=78&&(
    momentumTurn>=55||compression>=70||(Number.isFinite(m.rsi)&&m.rsi>=38&&m.rsi<=56)
  );
  const participationBreak=(
    (participation>=68||tradeParticipation>=68||pressure>=72)&&
    resistance>=78&&structure>=70&&
    (relative>=58||vwapScore>=60||compression>=72||ema>=72)
  );
  const quietCompression=compression>=82&&structure>=72&&resistance>=78&&(ema>=72||relative>=58||vwapScore>=60);
  const mode=absorption&&resistance>=72?'ABSORPTION_IGNITION':
    reversalAccumulation?'REVERSAL_ACCUMULATION':
    participationBreak?'PARTICIPATION_BREAKOUT_BUILD':
    quietCompression?'QUIET_COMPRESSION_BUILD':'EARLY_WATCH';
  const checks=[
    participation>=65||tradeParticipation>=65,
    resistance>=78,structure>=70,compression>=72,ema>=72,
    momentumTurn>=60,relative>=58,vwapScore>=60,pressure>=65||absorption,adxScore>=55
  ];
  const confirmations=checks.filter(Boolean).length;
  const base=(participation*.15+tradeParticipation*.10+structure*.12+resistance*.12+compression*.10+ema*.08+momentumTurn*.08+relative*.08+vwapScore*.06+pressure*.04+adxScore*.04+acceptance*.03);
  const modeBoost=mode==='ABSORPTION_IGNITION'?11:mode==='REVERSAL_ACCUMULATION'?9:mode==='QUIET_COMPRESSION_BUILD'?8:mode==='PARTICIPATION_BREAKOUT_BUILD'?5:0;
  const score=clamp(base+modeBoost);
  const antiChase=Number(m.priceChange24hAbs)<18&&(!Number.isFinite(m.r15)||Math.abs(m.r15)<6);
  const eligible=antiChase&&score>=68&&confirmations>=4&&mode!=='EARLY_WATCH';
  return {score,confirmations,mode,eligible,antiChase,absorption,components:{participation,tradeParticipation,structure,resistance,compression,ema,momentumTurn,relativeStrength:relative,vwap:vwapScore,pressure,adx:adxScore,acceptance}};
}
export function buildMicroFingerprint({oneMinute=[],fiveMinute=[],btcFiveMinute=[],ticker={},now=Date.now(),config=EARLY_EXPANSION_RADAR_DEFAULTS}={}){
  const cfg={...EARLY_EXPANSION_RADAR_DEFAULTS,...config};
  const i1=microSeriesIssues(oneMinute,'1m',now,cfg),i5=microSeriesIssues(fiveMinute,'5m',now,cfg),ib=microSeriesIssues(btcFiveMinute,'5m',now,cfg);
  const issues=[...i1.issues,...i5.issues,...ib.issues];
  if(issues.length)return {eligible:false,stage:'DATA_INSUFFICIENT',score:null,confirmation_count:0,confirmation_total:10,mode:'DATA_INSUFFICIENT',closed_candles_only:true,reason_codes:[...new Set(issues)].slice(0,30),risk_flags:[],metrics:{},category_scores:{}};
  const m1=i1.rows,m5=i5.rows,btc=ib.rows;
  if(m1.length<80||m5.length<40||btc.length<20)return {eligible:false,stage:'WARMING_UP',score:null,confirmation_count:0,confirmation_total:10,mode:'WARMING_UP',closed_candles_only:true,reason_codes:['MICRO_FINGERPRINT_WARMING_UP'],risk_flags:[],metrics:{},category_scores:{}};
  // Daily movement is required for anti-chase classification. Unknown must
  // stay unknown; treating it as 0% can make an extended/missing-data symbol
  // look like an untouched quiet base.
  if(!hasFiniteNumber(ticker?.priceChange24h))return {
    eligible:false,stage:'DATA_INSUFFICIENT',score:null,confirmation_count:0,confirmation_total:10,
    mode:'DATA_INSUFFICIENT',closed_candles_only:true,
    reason_codes:['TICKER_24H_CHANGE_UNKNOWN'],risk_flags:[],metrics:{},category_scores:{}
  };
  const r1=returns(m1,1),r3=returns(m1,3),r5=returns(m5,1),r15=returns(m5,3);
  const prev5=returns(m5.slice(0,-3),3),prev1=returns(m1.slice(0,-3),3);
  const accel5=Number.isFinite(r15)&&Number.isFinite(prev5)?r15-prev5:null;
  const accel1=Number.isFinite(r3)&&Number.isFinite(prev1)?r3-prev1:null;
  const rv1=microRvol(m1,30),rv5=microRvol(m5,20),tr1=microTradeRvol(m1,30),tr5=microTradeRvol(m5,20),taker=microTaker(m1,5);
  const b=bollinger(m5,20),hist=bbWidthHistory(m5,20,25),bbBase=median(hist),bbRatio=Number.isFinite(b?.width)&&bbBase>0?b.width/bbBase:null;
  const rangeNow=(Number(m5.at(-1).high)-Number(m5.at(-1).low))/Math.max(Number(m5.at(-1).close),1e-12)*100;
  const rangeBase=median(m5.slice(-31,-1).map(x=>(Number(x.high)-Number(x.low))/Math.max(Number(x.close),1e-12)*100));
  const rangeRatio=rangeBase>0?rangeNow/rangeBase:null;
  const atrNow=atr(m5,14),atrBase=median(Array.from({length:20},(_,k)=>{const end=m5.length-k;if(end<16)return null;return atr(m5.slice(0,end+1),14);}).filter(Number.isFinite));
  const atrRatio=Number.isFinite(atrNow)&&atrBase>0?atrNow/atrBase:null;
  const cs=closes(m5),e9=ema(cs,9),e21=ema(cs,21),e50=ema(cs,50),emaStack=Number.isFinite(e9)&&Number.isFinite(e21)&&Number.isFinite(e50)&&e9>=e21&&e21>=e50,emaReclaim=Number.isFinite(e9)&&Number.isFinite(e21)&&e9>=e21;
  const vw=vwap(m5,20),vwDist=Number.isFinite(vw)&&vw>0?(Number(m5.at(-1).close)/vw-1)*100:null;
  const rs=microRelativeStrength(m5,btc);
  const mac=macd(m5),macPrev=macd(m5.slice(0,-3)),macSlope=mac&&macPrev&&Number.isFinite(mac.histogram)&&Number.isFinite(macPrev.histogram)?mac.histogram-macPrev.histogram:null;
  const rsiNow=rsi(m5,14),rsiPrev=rsi(m5.slice(0,-3),14),rsiSlope=Number.isFinite(rsiNow)&&Number.isFinite(rsiPrev)?rsiNow-rsiPrev:null;
  const adxObj=adx(m5,14),adxNow=adxObj?.adx??null;
  const hl=higherLowScore(m5.slice(-48)),br=breakoutInfo(m5,20),location=closePosition(m5,30);
  const price24Abs=Math.abs(Number(ticker.priceChange24h));
  const m={rv1,rv5,tr1,tr5,takerRatio:taker.ratio,takerDelta:taker.delta,bbRatio,rangeRatio,atrRatio,emaStack,emaReclaim,relativeStrength:rs,r1,r5,r15,accel5,accel1,rsi:rsiNow,rsiSlope,macSlope,adx:adxNow,hlScore:hl.score,resistanceDistance:br.distance_pct,breakoutBroken:br.broken,location,vwapDistance:vwDist,priceChange24hAbs:price24Abs};
  const activityShock=assessQuietBaseActivityShock({fiveMinute:m5,ticker,now,config:cfg});
  const prof=scoreMicroProfile(m);
  const stage=!prof.antiChase?'ANTI_CHASE':prof.eligible?(prof.mode==='ABSORPTION_IGNITION'?'IGNITION_BUILD':'PRE_BREAK'):(prof.score>=58?'WATCH':'BASE_BUILD');
  return {
    eligible:prof.eligible,stage,score:hasFiniteNumber(prof.score)?Number(Number(prof.score).toFixed(1)):null,mode:prof.mode,confirmation_count:prof.confirmations,confirmation_total:10,closed_candles_only:true,
    activity_shock:activityShock,
    metrics:{return_1m:r1,return_3m:r3,return_5m:r5,return_15m:r15,acceleration_1m_pct:accel1,acceleration_5m_pct:accel5,rvol_1m:rv1,rvol_5m:rv5,trade_rvol_1m:tr1,trade_rvol_5m:tr5,taker_buy_ratio:taker.ratio,taker_buy_delta:taker.delta,bb_width:b?.width??null,bb_ratio:bbRatio,atr_ratio:atrRatio,ema9:e9,ema21:e21,ema50:e50,vwap:vw,vwap_distance_pct:vwDist,relative_strength_5m_pct:rs,macd_hist:mac?.histogram??null,macd_slope:macSlope,rsi:rsiNow,rsi_slope:rsiSlope,adx:adxNow,higher_low_count:hl.score,resistance_distance_pct:br.distance_pct,resistance:br.resistance,close_location_pct:location,range_compression_ratio:rangeRatio,price_change_24h_abs:price24Abs,absorption:prof.absorption},
    category_scores:prof.components,
    reasons:[prof.components.participation>=75?'MICRO_VOLUME_ACCELERATION':null,prof.components.tradeParticipation>=75?'MICRO_TRADE_ACCELERATION':null,prof.absorption?'LIQUIDITY_ABSORPTION_REVERSAL':null,prof.components.compression>=82?'MICRO_COMPRESSION':null,prof.components.structure>=70?'MICRO_STRUCTURE':null,prof.components.ema>=72?'MICRO_EMA_RECLAIM':null,prof.components.resistance>=78?'MICRO_RESISTANCE_PRESSURE':null,prof.components.relativeStrength>=60?'MICRO_RELATIVE_STRENGTH':null,prof.components.vwap>=60?'MICRO_VWAP_RECLAIM':null,prof.components.momentumTurn>=60?'MICRO_MOMENTUM_TURN':null,prof.components.adx>=55?'MICRO_ADX_TREND':null,prof.mode==='REVERSAL_ACCUMULATION'?'MICRO_REVERSAL_ACCUMULATION':null].filter(Boolean),
    risk_flags:[!prof.antiChase?'MICRO_ANTI_CHASE':null,price24Abs>=12?'MICRO_DAILY_EXTENSION_WARNING':null,Number.isFinite(r15)&&Math.abs(r15)>=5?'MICRO_FAST_EXTENSION_WARNING':null].filter(Boolean),
    source:'Binance Public REST'
  };
}

/**
 * Maintain an effective scan cadence without dropping a whole poll interval when a
 * cycle runs slightly longer than its configured cadence. A busy/error result gets
 * a short bounded retry; every actual tick remains protected by the existing busy flag.
 */
export function nextEarlyExpansionPollDelayMs(pollMs,elapsedMs,completed=true){
  const poll=Math.max(1,Number(pollMs)||45000);
  if(completed!==true)return Math.min(5000,Math.max(1000,poll));
  return Math.max(0,poll-Math.max(0,Number(elapsedMs)||0));
}

export function isMarketWideCachePoolReady(cacheProof, minimumCoverageRatio=0.10){
  const expected=Number(cacheProof?.expected_symbols);
  const ready=Number(cacheProof?.ready_symbols);
  const ratio=Number.isFinite(expected)&&expected>0&&Number.isFinite(ready)
    ?Math.max(0,Math.min(1,ready/expected)):0;
  const minimum=Math.max(0.10,Math.min(1,Number.isFinite(Number(minimumCoverageRatio))?Number(minimumCoverageRatio):0.10));
  return cacheProof?.websocket_live===true&&
    cacheProof?.websocket_subscription_complete===true&&
    cacheProof?.websocket_sync_ready===true&&ratio>=minimum;
}

/**
 * Allow candidate pooling from a fresh, validated closed-candle cache while the
 * WebSocket is connecting/rebuilding. The light scan and each downstream scan
 * independently validate candle freshness/continuity; this is not permission to
 * label old or missing data as live. A small/unready cache still fails closed.
 */
export function isMarketWideCacheFallbackPoolReady(cacheProof, lightScanCoverageReady=false, minimumCoverageRatio=0.10){
  if(lightScanCoverageReady!==true)return false;
  const expected=Number(cacheProof?.expected_symbols);
  const ready=Number(cacheProof?.ready_symbols);
  if(!Number.isFinite(expected)||expected<=0||!Number.isFinite(ready)||ready<0)return false;
  const ratio=Math.max(0,Math.min(1,ready/expected));
  const minimum=Math.max(0.10,Math.min(1,Number.isFinite(Number(minimumCoverageRatio))?Number(minimumCoverageRatio):0.10));
  return ratio>=minimum;
}

const FIVE_MINUTE_MS = 5 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const RADAR8_MICRO_5M_CACHE_MAX_WINDOWS = 36;
const RADAR8_DEEP_CANDLE_CACHE_MAX_WINDOWS = 128;
const TRUSTED_FIVE_MINUTE_CACHE_SOURCES = new Set([
  'BINANCE_PUBLIC_WS', 'BINANCE_PUBLIC_REST', 'BINANCE_PUBLIC_REST_CACHE'
]);

/**
 * Reuse only a complete, contiguous, fresh Binance 5m CLOSED-candle window.
 * Any gap, open/future candle, weak source, missing activity field or stale tail
 * forces the original REST path; cache state can never silently reduce coverage.
 */
function usableCachedFiveMinuteSeries(cache, symbol, now, requestedLimit, freshnessMs) {
  const limit = Math.max(1, Math.trunc(Number(requestedLimit) || 180));
  let series;
  // Real cache implementations accept a tail limit, allowing BTC context to ask
  // for 120 bars while smaller consumers avoid cloning the entire cache. Test
  // doubles or legacy providers may ignore the optional second argument safely.
  try { series = cache?.getSeries?.(symbol, limit); } catch { return null; }
  const all = Array.isArray(series?.candles) ? series.candles : [];
  if (all.length < limit) return null;
  const rows = all.slice(-limit);
  const trusted = row => TRUSTED_FIVE_MINUTE_CACHE_SOURCES.has(String(row?.source || series?.source || ''));
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const openTime = Number(row?.openTime), closeTime = Number(row?.closeTime);
    const open = Number(row?.open), high = Number(row?.high), low = Number(row?.low), close = Number(row?.close);
    const volume = Number(row?.volume), tradeCount = Number(row?.tradeCount);
    const takerBase = Number(row?.takerBuyBaseVolume), takerQuote = Number(row?.takerBuyQuoteVolume);
    if (row?.closed !== true || !trusted(row) ||
        !Number.isFinite(openTime) || !Number.isFinite(closeTime) ||
        closeTime !== openTime + FIVE_MINUTE_MS - 1 || closeTime >= now ||
        !Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close) ||
        open <= 0 || close <= 0 || low <= 0 || high < Math.max(open, close) || low > Math.min(open, close) ||
        !Number.isFinite(volume) || volume < 0 || !Number.isFinite(tradeCount) || tradeCount < 0 ||
        !Number.isFinite(takerBase) || takerBase < 0 || !Number.isFinite(takerQuote) || takerQuote < 0) {
      return null;
    }
    if (index > 0 && openTime - Number(rows[index - 1].openTime) !== FIVE_MINUTE_MS) return null;
  }
  const latest = rows.at(-1);
  const expectedCloseTime = Math.floor(Number(now) / FIVE_MINUTE_MS) * FIVE_MINUTE_MS - 1;
  if (Number(latest?.closeTime) !== expectedCloseTime ||
      Number(now) - Number(latest.closeTime) > Math.max(FIVE_MINUTE_MS, Number(freshnessMs) || 8 * 60 * 1000)) {
    return null;
  }
  return { candles: rows, source: String(latest.source || series?.source || 'BINANCE_PUBLIC_REST_CACHE') };
}

const TRUSTED_ONE_HOUR_CONTEXT_SOURCES = new Set([
  'BINANCE_PUBLIC_REST', 'BINANCE_PUBLIC_REST_CACHE'
]);

/**
 * Reuse only 60 contiguous, verified, closed BTC 1h REST candles whose last close
 * is the most recent completed hour. The cache is invalidated at the next hour
 * boundary, so an in-progress or stale hourly candle can never enter the context.
 */
function usableCachedClosedOneHourSeries(cache, now, requestedLimit=60) {
  const source = String(cache?.source || '');
  const all = Array.isArray(cache?.candles) ? cache.candles : [];
  const limit = Math.max(60, Math.trunc(Number(requestedLimit) || 60));
  if (all.length < limit) return null;
  const rows = all.slice(-limit);
  const expectedClose = Math.floor(Number(now) / ONE_HOUR_MS) * ONE_HOUR_MS - 1;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const openTime = Number(row?.openTime), closeTime = Number(row?.closeTime);
    const open = Number(row?.open), high = Number(row?.high), low = Number(row?.low), close = Number(row?.close);
    const volume = Number(row?.volume), tradeCount = Number(row?.tradeCount);
    const quoteVolume = Number(row?.quoteVolume);
    const candleSource = String(row?.source || source);
    if (row?.closed !== true || !TRUSTED_ONE_HOUR_CONTEXT_SOURCES.has(candleSource) ||
        !Number.isFinite(openTime) || !Number.isFinite(closeTime) ||
        closeTime !== openTime + ONE_HOUR_MS - 1 || closeTime >= Number(now) ||
        !Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close) ||
        open <= 0 || close <= 0 || low <= 0 || high < Math.max(open, close) || low > Math.min(open, close) ||
        !Number.isFinite(volume) || volume < 0 || !Number.isFinite(quoteVolume) || quoteVolume < 0 ||
        !Number.isFinite(tradeCount) || tradeCount < 0) return null;
    if (index > 0 && openTime - Number(rows[index - 1].openTime) !== ONE_HOUR_MS) return null;
  }
  const latest = rows.at(-1);
  if (Number(latest?.closeTime) !== expectedClose) return null;
  return {candles:rows, source:String(latest.source || source || 'BINANCE_PUBLIC_REST')};
}

/**
 * Reuse complete, fresh, closed BTC candle windows for market context. Five-minute
 * data prefers the shared WebSocket/REST cache; hourly data reuses only the last
 * closed, contiguous REST window until a new hour closes. Any failed check falls
 * back to public REST without lowering coverage or signal-quality gates.
 */
export async function fetchRadar8MarketContext({rest, marketWideKlineCache=null, cachedFiveMinuteContext=null, cachedOneHourContext=null, config={}, eligible=[], now=Date.now()}={}) {
  if (!rest || typeof rest.klines !== 'function') throw new Error('RADAR8_MARKET_CONTEXT_REST_REQUIRED');
  const fiveMinuteLimit = Math.max(80, Math.trunc(Number(config.fiveMinuteKlines) || 120));
  const oneHourLimit = 60;
  const sharedFiveMinute = usableCachedFiveMinuteSeries(
    marketWideKlineCache, 'BTCUSDT', Number(now), fiveMinuteLimit, config.freshness5mMs
  );
  const localFiveMinute = sharedFiveMinute ? null : usableCachedFiveMinuteSeries({
    getSeries: () => cachedFiveMinuteContext
  }, 'BTCUSDT', Number(now), fiveMinuteLimit, config.freshness5mMs);
  const cachedFiveMinute = sharedFiveMinute || localFiveMinute;
  const cachedOneHour = usableCachedClosedOneHourSeries(
    cachedOneHourContext, Number(now), oneHourLimit
  );
  const [m5, m1] = await Promise.all([
    cachedFiveMinute
      ? Promise.resolve(cachedFiveMinute)
      // One extra row ensures 120 CLOSED candles remain available when REST also
      // returns the current open 5m candle. Open candles are filtered before use.
      : rest.klines('BTCUSDT', '5m', {limit:fiveMinuteLimit + 1}),
    cachedOneHour
      ? Promise.resolve(cachedOneHour)
      : rest.klines('BTCUSDT', '1h', {limit:oneHourLimit + 1})
  ]);
  const fiveMinuteFromRest = Array.isArray(m5?.candles)
    ? m5.candles.filter(row => row?.closed === true && Number(row?.closeTime) <= Number(now)).slice(-fiveMinuteLimit)
    : [];
  const fiveMinuteSource = String(m5?.source || 'BINANCE_PUBLIC_REST');
  const fiveMinuteContextCache = cachedFiveMinute || usableCachedFiveMinuteSeries({
    getSeries: () => ({candles:fiveMinuteFromRest,source:fiveMinuteSource})
  }, 'BTCUSDT', Number(now), fiveMinuteLimit, config.freshness5mMs);
  const btcFive = Array.isArray(fiveMinuteContextCache?.candles)
    ? fiveMinuteContextCache.candles : fiveMinuteFromRest;
  const oneHourFromRest = Array.isArray(m1?.candles)
    ? m1.candles.filter(row => row?.closed === true && Number(row?.closeTime) <= Number(now)).slice(-oneHourLimit)
    : [];
  const oneHourContextCache = cachedOneHour || usableCachedClosedOneHourSeries({
    candles:oneHourFromRest,
    source:String(m1?.source || 'BINANCE_PUBLIC_REST')
  }, Number(now), oneHourLimit);
  const oneHour = Array.isArray(oneHourContextCache?.candles) ? oneHourContextCache.candles : oneHourFromRest;
  const marketMoves = (Array.isArray(eligible) ? eligible : [])
    .map(row => row?.priceChange24h).filter(hasFiniteNumber).map(Number);
  return {
    btcFive,
    fiveMinuteContextCache,
    oneHourContextCache,
    marketContext: {
      fiveMinute:btcFive,
      oneHour,
      marketMedianChange24hPct:median(marketMoves),
      marketBreadthPct:marketMoves.length ? marketMoves.filter(value => value > 0).length / marketMoves.length * 100 : null
    },
    fiveMinuteCacheHit:Boolean(sharedFiveMinute),
    fiveMinuteContextCacheHit:Boolean(cachedFiveMinute),
    oneHourCacheHit:Boolean(cachedOneHour)
  };
}

function usableLocalFiveMinuteSeries(entry, now, requestedLimit, freshnessMs) {
  const all=Array.isArray(entry?.candles)?entry.candles:[];
  const limit=Math.max(1,Math.trunc(Number(requestedLimit)||180));
  if(all.length<limit)return null;
  const rows=all.slice(-limit),expectedClose=Math.floor(now/FIVE_MINUTE_MS)*FIVE_MINUTE_MS-1;
  for(let index=0;index<rows.length;index++){
    const row=rows[index],openTime=Number(row?.openTime),closeTime=Number(row?.closeTime);
    const open=Number(row?.open),high=Number(row?.high),low=Number(row?.low),close=Number(row?.close);
    const volume=Number(row?.volume),tradeCount=Number(row?.tradeCount);
    const takerBase=Number(row?.takerBuyBaseVolume),takerQuote=Number(row?.takerBuyQuoteVolume);
    if(row?.closed!==true||!TRUSTED_FIVE_MINUTE_CACHE_SOURCES.has(String(row?.source||entry?.source||''))||
      !Number.isFinite(openTime)||!Number.isFinite(closeTime)||closeTime!==openTime+FIVE_MINUTE_MS-1||closeTime>=now||
      !Number.isFinite(open)||!Number.isFinite(high)||!Number.isFinite(low)||!Number.isFinite(close)||
      open<=0||close<=0||low<=0||high<Math.max(open,close)||low>Math.min(open,close)||
      !Number.isFinite(volume)||volume<0||!Number.isFinite(tradeCount)||tradeCount<0||
      !Number.isFinite(takerBase)||takerBase<0||!Number.isFinite(takerQuote)||takerQuote<0)return null;
    if(index>0&&openTime-Number(rows[index-1].openTime)!==FIVE_MINUTE_MS)return null;
  }
  const latest=rows.at(-1);
  if(Number(latest?.closeTime)!==expectedClose||now-Number(latest.closeTime)>Math.max(FIVE_MINUTE_MS,Number(freshnessMs)||8*60*1000))return null;
  return {candles:rows,source:String(latest.source||entry?.source||'BINANCE_PUBLIC_REST_CACHE')};
}

function radar8RestPressureRatios(restHealth = {}) {
  const rawWeight=restHealth?.shared_estimated_weight_last_minute;
  const weight=Number(rawWeight);
  const weightLimit=Math.max(1,Number(restHealth?.shared_max_weight_per_minute)||4000);
  const weightRatio=rawWeight!=null&&Number.isFinite(weight)?Math.max(0,weight/weightLimit):null;
  const rawRequests=restHealth?.shared_requests_last_minute;
  const requests=Number(rawRequests);
  const requestLimit=Math.max(1,Number(restHealth?.shared_max_requests_per_minute)||600);
  const requestRatio=rawRequests!=null&&Number.isFinite(requests)?Math.max(0,requests/requestLimit):null;
  return {weightRatio,requestRatio};
}

const RADAR8_MEMORY_SOFT_CAP_BYTES=Math.floor(.34*1024*1024*1024);
const RADAR8_MEMORY_HARD_CAP_BYTES=Math.floor(.36*1024*1024*1024);
function currentRadar8RssBytes(){
  try{
    return typeof process!=='undefined'&&typeof process.memoryUsage==='function'
      ?Number(process.memoryUsage().rss)||null:null;
  }catch{return null;}
}
function radar8MemoryConcurrencyCap(rssBytes){
  if(rssBytes===null||rssBytes===undefined||rssBytes==='')return null;
  const rss=Number(rssBytes);
  if(!Number.isFinite(rss)||rss<=0)return null;
  if(rss>=RADAR8_MEMORY_HARD_CAP_BYTES)return 2;
  if(rss>=RADAR8_MEMORY_SOFT_CAP_BYTES)return 3;
  return null;
}

export function adaptiveRadar8MicroConcurrency(configuredConcurrency, cacheHealth = {}, restHealth = {}, candidateCount = 18, previousCycleDurationMs = null, currentRssBytes = null) {
  const base = Math.max(1, Math.min(12, Math.trunc(Number(configuredConcurrency) || 6)));
  const candidates = Math.max(0, Math.trunc(Number(candidateCount) || 0));
  if (!candidates) return 1;
  const expected = Number(cacheHealth?.expected_symbols);
  const ready = Number(cacheHealth?.ready_symbols);
  const readyRatio = Number.isFinite(expected) && expected > 0 && Number.isFinite(ready)
    ? Math.max(0, Math.min(1, ready / expected)) : 0;
  const {weightRatio,requestRatio}=radar8RestPressureRatios(restHealth);
  const measuredRequestAndWeightHeadroom=weightRatio!==null&&requestRatio!==null;
  let target = base;

  // Enforce the shared budget guard first: approaching either quota caps worker
  // pressure even when the market cache is warm, rather than letting a larger
  // configured base keep spawning requests into a saturated budget.
  if (measuredRequestAndWeightHeadroom &&
      (weightRatio >= 0.75 || requestRatio >= 0.75)) {
    target = Math.max(2, Math.min(base, 4));
  } else if (readyRatio >= 0.70 && measuredRequestAndWeightHeadroom &&
      weightRatio < 0.55 && requestRatio < 0.55) {
    target = Math.min(10, base + 4);
  } else if (readyRatio >= 0.25 && measuredRequestAndWeightHeadroom &&
      weightRatio < 0.70 && requestRatio < 0.70) {
    // A partially warmed cache (>=25%) still benefits from two workers when both
    // REST counters show headroom; the former 35% gate left cold-start cycles at
    // six workers while half the selected symbols were falling back to REST.
    target = Math.min(8, base + 2);
  }
  // A slow previous cycle is a stronger signal than warm-cache headroom: cap
  // the next Micro workers until a later completed cycle returns within budget.
  const previousDuration=previousCycleDurationMs===null||previousCycleDurationMs===undefined
    ?null:Number(previousCycleDurationMs);
  if(Number.isFinite(previousDuration)&&previousDuration>60_000)target=Math.min(target,4);
  const memoryCap=radar8MemoryConcurrencyCap(currentRssBytes);
  if(memoryCap!==null)target=Math.min(target,memoryCap);
  return Math.max(1, Math.min(candidates, target));
}

/**
 * Reduce the next deep batch only after an over-budget completed cycle. Keep
 * the configured batch when timings are healthy, so fair rotation still advances.
 */
export function adaptiveRadar8DeepCandidateTarget(configuredCandidateCount, previousCycleDurationMs = null) {
  const configured = Math.max(1, Math.min(18, Math.trunc(Number(configuredCandidateCount) || 18)));
  const duration = previousCycleDurationMs === null || previousCycleDurationMs === undefined
    ? null : Number(previousCycleDurationMs);
  return Number.isFinite(duration) && duration > 60_000
    ? Math.max(1, Math.floor(configured * 0.75))
    : configured;
}

export function adaptiveRadar8DeepConcurrency(configuredConcurrency, cacheHealth = {}, restHealth = {}, candidateCount = 5, currentRssBytes = null) {
  const base = Math.max(1, Math.min(6, Math.trunc(Number(configuredConcurrency) || 4)));
  const candidates = Math.max(0, Math.trunc(Number(candidateCount) || 0));
  if (!candidates) return 1;
  const expected = Number(cacheHealth?.expected_symbols);
  const ready = Number(cacheHealth?.ready_symbols);
  const readyRatio = Number.isFinite(expected) && expected > 0 && Number.isFinite(ready)
    ? Math.max(0, Math.min(1, ready / expected)) : 0;
  const {weightRatio,requestRatio}=radar8RestPressureRatios(restHealth);
  // Deep scans promote by one worker only with measured headroom in both shared
  // budgets; a healthy weight number alone is not enough under count-based limits.
  let target = readyRatio >= 0.70 && weightRatio !== null && requestRatio !== null &&
      weightRatio < 0.55 && requestRatio < 0.55
    ? Math.min(6, base + 1) : base;
  const memoryCap=radar8MemoryConcurrencyCap(currentRssBytes);
  if(memoryCap!==null)target=Math.min(target,memoryCap);
  return Math.max(1, Math.min(candidates, target));
}

export class EarlyExpansionRadar{
  constructor({rest,store,pushManager=null,marketWideKlineCache=null,config={},clock=()=>Date.now(),logger=console}={}){
    if(!rest)throw new Error('REST_CLIENT_REQUIRED');
    if(!store)throw new Error('STORE_REQUIRED');
    this.rest=rest;this.store=store;this.pushManager=pushManager;this.marketWideKlineCache=marketWideKlineCache;
    this.config={...EARLY_EXPANSION_RADAR_DEFAULTS,...config};
    this.clock=clock;this.logger=logger;
    this.cachedBtcFiveMinuteContext=null;
    this.cachedBtcOneHourContext=null;
    this.marketWideBookTickerCache=new Map();
    this.marketWideBookTickerAt=0;
    this.marketWideBookTickerTask=null;
    this.marketWideBookTickerStats={status:'NOT_FETCHED',response_rows:0,valid_rows:0,checked_at_ms:0,error_code:null};
    this.marketWideLightScan=new MarketWideLightScan({config:{
      candidateLimit:this.config.marketWideLightScanCandidateLimit,
      rotationReserve:this.config.marketWideLightScanRotationReserve,
      minimumReadyCandidates:this.config.marketWideLightScanMinReadyCandidates,
      minimumCoverageRatio:this.config.marketWideLightScanMinCoverageRatio,
      maxCandleAgeMs:this.config.marketWideLightScanMaxCandleAgeMs,
      minClosedCandles:this.config.marketWideLightScanMinClosedCandles,
      maxClosedCandles:this.config.marketWideLightScanMaxClosedCandles
    },clock});
    this.running=false;this.busy=false;this.busySinceAtMs=null;this.scanGeneration=0;this.activeCycleCancel=null;this.lastScanCompletedAtMs=null;this.lastScanDurationMs=null;this.timer=null;this.universe=[];this.universeAt=0;
    this.fastState=new Map();this.lastAlertAt=new Map();this.lastAlertScore=new Map();this.lastBand=new Map();
    this.lastActivityShockAt=new Map();this.lastActivityShockKeyBySymbol=new Map();this.activityShockTimestamps=[];this.fastShockPendingUntil=new Map();
    this.lastEarlyFlowWatchAt=new Map();this.lastEarlyFlowWatchKeyBySymbol=new Map();
    this.lastQuietBaseWatchAt=new Map();this.lastQuietBaseWatchKeyBySymbol=new Map();
    this.lastMicroScanCycleBySymbol=new Map();this.lastDeepScanCycleBySymbol=new Map();
    this.scheduler=new ScanSchedulerJournal({radar:'RADAR_8',store,clock,logger});
    this.preExpansionOutcomeRecorder=createPreExpansionSignalRecordQueue({store,logger,maxPending:1500,batchSize:32});
    this.lastDeepAtBySymbol=new Map();this.firstEligibleAtBySymbol=new Map();
    this.journeyStateHydrated=false;this.lastJourneyArchive=null;this.lastJourneyError=null;
    this.outcomeBackfillTask=null;
    this.outcomeBackfillNextAttemptAt=0;
    this.lastOutcomeBackfillThrottleLogAt=0;
    this.microFiveMinuteWindowCache=new Map();
    this.marketWideCacheArchiveHydrationAttempted=false;this.marketWideCacheArchiveHydration=null;this.marketWideCacheArchiveHydrationTask=null;this.marketWideCacheArchiveHydrationAttemptAtBySymbol=new Map();this.marketWideCacheArchiveLastEligibleSymbols=new Set();
    this.deepCandleWindowCache=new Map();this.deepCandleCacheHitTotal=0;this.deepCandleCacheMissTotal=0;
    this.schedulerBufferEventsDroppedTotal=0;
    this.latestCandidates=[];this.lastResult=null;this.lastScanAtMs=null;this.lastError=null;this.scans=0;this.alertCount=0;
    this.fastScannedTotal=0;this.failedTotal=0;this.failedSymbols=[];this.lastCoverage=emptyEarlyExpansionUniverse(this.config,this.config.quote);
  }
  async hydrateScanJourneyState(){
    if(this.journeyStateHydrated)return;
    this.journeyStateHydrated=true;
    if(typeof this.store.getScanJourneyState!=='function')return;
    const state=await this.store.getScanJourneyState();
    this.scans=Math.max(this.scans,Number(state?.cycle_sequence)||0);
    this.lastMicroScanCycleBySymbol=new Map(Object.entries(state?.last_micro_cycle_by_symbol||{}).map(([k,v])=>[k,Number(v)||0]));
    this.lastDeepScanCycleBySymbol=new Map(Object.entries(state?.last_deep_cycle_by_symbol||{}).map(([k,v])=>[k,Number(v)||0]));
    this.lastDeepAtBySymbol=new Map(Object.entries(state?.last_deep_at_by_symbol||{}).map(([k,v])=>[k,Number(v)||0]));
    this.firstEligibleAtBySymbol=new Map(Object.entries(state?.eligible_since_by_symbol||{}).map(([k,v])=>[k,Number(v)||this.clock()]));
  }
  start(){
    if(this.running)return;
    this.running=true;this.lastError=null;
    const scheduleNext=delayMs=>{
      if(!this.running)return;
      this.timer=setTimeout(()=>{void runCycle();},Math.max(0,Number(delayMs)||0));
    };
    const runCycle=async()=>{
      if(!this.running)return;
      const cycleStartedPerf=performance.now();
      let completed=false;
      try{completed=await this.tick();}
      catch(e){this.noteError(e,'scheduled-tick');}
      const scanDurationMs=Math.max(0,performance.now()-cycleStartedPerf);
      try{
        const cleanupStarted=performance.now();
        const cleanup=this.cleanupRuntimeRingBuffers(this.clock());
        const ringCleanupMs=Math.max(0,performance.now()-cleanupStarted);
        const beforeGc=process.memoryUsage();
        const gcAvailable=typeof globalThis.gc==='function';
        const gcStarted=performance.now();
        if(gcAvailable)globalThis.gc();
        const gcDurationMs=Math.max(0,performance.now()-gcStarted);
        const afterGc=process.memoryUsage();
        const cycleTotalMs=Math.max(0,performance.now()-cycleStartedPerf);
        const rssCapBytes=Math.floor(.360*1024*1024*1024);
        this.logger.info?.('[RADARX_POST_CYCLE_MEMORY] '+JSON.stringify({
          radar:'RADAR_8',build_version:'Build 224',cycle:this.scans,completed,
          scan_duration_ms:Math.round(scanDurationMs),ring_cleanup_ms:Number(ringCleanupMs.toFixed(2)),
          forced_gc_available:gcAvailable,forced_gc_ran:gcAvailable,
          forced_gc_ms:Number(gcDurationMs.toFixed(2)),cycle_with_gc_ms:Math.round(cycleTotalMs),
          memory_before_gc_bytes:{rss:beforeGc.rss,heap_used:beforeGc.heapUsed,heap_total:beforeGc.heapTotal,external:beforeGc.external,array_buffers:beforeGc.arrayBuffers},
          memory_after_gc_bytes:{rss:afterGc.rss,heap_used:afterGc.heapUsed,heap_total:afterGc.heapTotal,external:afterGc.external,array_buffers:afterGc.arrayBuffers},
          rss_cap_bytes:rssCapBytes,rss_after_gc_gib:Number((afterGc.rss/(1024**3)).toFixed(4)),
          rss_under_036_gib:afterGc.rss<=rssCapBytes,cleanup
        }));
      }catch(e){this.noteError(e,'post-cycle-memory-maintenance');}
      const elapsedMs=Math.max(0,performance.now()-cycleStartedPerf);
      let nextDelayMs=nextEarlyExpansionPollDelayMs(this.config.pollMs,elapsedMs,completed);
      try{
        const retryAt=Number(this.rest.health?.()?.rate_limited_until)||0;
        const retryInMs=Math.max(0,retryAt-this.clock());
        // Long Retry-After windows must not keep busy=true for hours.
        // Defer another cycle until the cooldown expires, capped to an hourly recheck.
        if(retryInMs>0)nextDelayMs=Math.max(nextDelayMs,Math.min(retryInMs+250,60*60*1000));
        if(retryInMs>1500&&completed!==true){
          this.logger.warn?.('[RADARX_RATE_LIMIT_BACKOFF] '+JSON.stringify({
            radar:'RADAR_8',retry_in_ms:Math.ceil(retryInMs),scheduled_delay_ms:Math.ceil(nextDelayMs),
            source:'BINANCE_PUBLIC_REST',scan_busy_released:true
          }));
        }
      }catch(error){this.noteError(error,'rate-limit-backoff');}
      scheduleNext(nextDelayMs);
    };
    // tick() refreshes the universe when it is first empty. Starting immediately
    // avoids a separate bootstrap scan racing the scheduler's first timer.
    scheduleNext(0);
  }
  async stop(){
    this.running=false;
    // Invalidate this generation before a watchdog restart can begin a new cycle.
    this.scanGeneration++;
    const cancel=this.activeCycleCancel;
    this.activeCycleCancel=null;
    this.busy=false;
    this.busySinceAtMs=null;
    try{cancel?.();}catch{}
    if(this.timer)clearTimeout(this.timer);
    this.timer=null;
    this.marketWideKlineCache?.stop?.();
  }
  async recordWatchOnlyAlert(alert,eventType='RADAR8_WATCH_ONLY_TRACE'){
    const symbol=String(alert?.symbol||'').trim().toUpperCase();
    const evidence=alert?.early_flow_watch_evidence||
      alert?.quiet_base_pre_expansion?.metrics?.buy_pressure_transition||{};
    const traceAt=this.clock();
    // Keep watch observations out of the actionable-alert feed, but allow validated,
    // fresh, liquid WATCH_EARLY evidence to use the dedicated non-entry push route.
    alert.watch_only=true;
    alert.entry_eligible=false;
    alert.market='SPOT';
    alert.paper_trading=true;
    alert.real_order_execution=false;
    alert.confidence_score='UNKNOWN';
    let pushResult=null;
    let pushStatus='PUSH_PROVIDER_NOT_CONFIGURED';
    let pushAttempted=false;
    if(typeof this.pushManager?.notifyRadarWatchOnlyAlert==='function'){
      try{
        pushResult=await this.pushManager.notifyRadarWatchOnlyAlert(alert);
        pushStatus=String(pushResult?.status||'WATCH_ONLY_PUSH_UNKNOWN');
        pushAttempted=pushResult?.attempted===true||Number(pushResult?.attempted_count)>0;
      }catch(error){
        pushStatus='WATCH_ONLY_PUSH_FAILED';
        this.noteError(error,'watch-only-push');
      }
    }
    alert.notification_status=pushStatus;
    const trace={...alert,event_type:eventType,feed_status:'TRACE_ONLY',
      notification_status:pushStatus,push_attempted:pushAttempted,
      push_result_status:pushResult?.status??null,
      push_result_reason:pushResult?.reason??null,
      push_sent_count:Number(pushResult?.sent_count)||0,
      push_attempted_count:Number(pushResult?.attempted_count)||0,
      trace_at:traceAt};
    let stored=false;
    try{
      if(typeof this.store.appendEarlyExpansionEvent!=='function')throw new Error('WATCH_TRACE_WRITER_UNAVAILABLE');
      await this.store.appendEarlyExpansionEvent(trace);
      stored=true;
    }catch(error){this.noteError(error,'watch-only-alert-trace');}
    const closeTime=Number(alert?.detected_candle_close_time??evidence.closed_candle_close_time??
      alert?.quiet_base_pre_expansion?.candle_close_time_ms);
    this.logger.info?.('[RADAR8_WATCH_ONLY_ALERT]',JSON.stringify({
      id:alert?.id||null,symbol,event:alert?.event||null,feed_status:stored?'TRACE_ONLY':'TRACE_STORE_FAILED',
      notification_status:pushStatus,push_attempted:pushAttempted,
      push_result_status:pushResult?.status??null,push_result_reason:pushResult?.reason??null,
      push_sent_count:Number(pushResult?.sent_count)||0,
      quote_volume_24h:hasFiniteNumber(alert?.quote_volume_24h)?Number(alert.quote_volume_24h):null,
      micro_data_validated:alert?.micro_data_validated===true,
      liquidity_evidence_status:alert?.liquidity_evidence_status??null,
      source:alert?.source||'UNKNOWN',price:Number(alert?.price)||null,
      price_change_24h:Number.isFinite(Number(alert?.price_change_24h))?Number(alert.price_change_24h):null,
      closed_candles_only:evidence.closed_candles_only===true,
      closed_candle_close_time:Number.isFinite(closeTime)?closeTime:null,
      closed_candle_age_ms:Number.isFinite(closeTime)?Math.max(0,traceAt-closeTime):null,
      quiet_base_classification:alert?.quiet_base_pre_expansion?.classification??null,
      near_miss_transition_signal_count:Number.isFinite(Number(alert?.quiet_base_pre_expansion?.metrics?.buy_pressure_transition?.near_miss_signal_count))
        ?Number(alert.quiet_base_pre_expansion.metrics.buy_pressure_transition.near_miss_signal_count):null,
      micro_score:Number.isFinite(Number(evidence.micro_score))?Number(evidence.micro_score):null,
      confirmation_count:Number.isFinite(Number(evidence.confirmation_count))?Number(evidence.confirmation_count):null,
      rvol_1m:Number.isFinite(Number(evidence.rvol_1m))?Number(evidence.rvol_1m):null,
      rvol_5m:Number.isFinite(Number(evidence.rvol_5m))?Number(evidence.rvol_5m):null,
      trade_rvol_1m:Number.isFinite(Number(evidence.trade_rvol_1m))?Number(evidence.trade_rvol_1m):null,
      trade_rvol_5m:Number.isFinite(Number(evidence.trade_rvol_5m))?Number(evidence.trade_rvol_5m):null,
      acceleration_1m_pct:Number.isFinite(Number(evidence.acceleration_1m_pct))?Number(evidence.acceleration_1m_pct):null,
      acceleration_5m_pct:Number.isFinite(Number(evidence.acceleration_5m_pct))?Number(evidence.acceleration_5m_pct):null,
      return_1m:Number.isFinite(Number(evidence.return_1m))?Number(evidence.return_1m):null,
      return_5m:Number.isFinite(Number(evidence.return_5m))?Number(evidence.return_5m):null,
      risk_flags:Array.isArray(alert?.risk_flags)?alert.risk_flags.slice(0,8):[],
      reason_codes:Array.isArray(alert?.reason_codes)?alert.reason_codes.slice(0,8):[],
      entry_eligible:false
    }));
    return {stored,pushStatus,pushAttempted,pushResult};
  }
  noteError(e,where='scan'){this.lastError=String(e?.message??e);this.logger.warn?.('EARLY_EXPANSION_RADAR_'+where,this.lastError);}
  normalizeQuote(quote=this.config.quote){
    const q=String(quote||this.config.quote).trim().toUpperCase();
    if(!/^[A-Z0-9]{2,10}$/.test(q))throw new Error('INVALID_QUOTE');
    if(q!==String(this.config.quote).toUpperCase())throw new Error('QUOTE_NOT_CONFIGURED');
    return q;
  }
  async refreshUniverse(quote=this.config.quote){
    const q=this.normalizeQuote(quote);
    const r=await this.rest.request('/api/v3/exchangeInfo');
    this.universe=buildSpotUniverse(r.data,q).map(x=>x.symbol);
    this.universeAt=this.clock();
    this.lastCoverage=emptyEarlyExpansionUniverse(this.config,q);
  }
  async tickerRows(quote=this.config.quote){
    const q=this.normalizeQuote(quote);
    const r=await this.rest.request('/api/v3/ticker/24hr');
    return {rows:(Array.isArray(r.data)?r.data:[]).map(x=>normalizeRadarTickerRow(x,q)).filter(Boolean),source:r.source};
  }
  async refreshMarketWideBookTickerSnapshot(maxAgeMs=20_000){
    const now=this.clock();
    if(this.marketWideBookTickerCache.size&&now-this.marketWideBookTickerAt<=maxAgeMs)
      return this.marketWideBookTickerCache;
    if(this.marketWideBookTickerTask)return this.marketWideBookTickerTask;
    const task=(async()=>{
      try{
        // One public all-symbol bookTicker snapshot supplies the real best bid/ask
        // without issuing a depth request for every eligible symbol.
        const response=await this.rest.request('/api/v3/ticker/bookTicker');
        const raw=Array.isArray(response?.data)?response.data:[];
        const next=new Map();
        for(const row of raw){
          const symbol=String(row?.symbol||'').trim().toUpperCase();
          const bid=Number(row?.bidPrice),ask=Number(row?.askPrice);
          if(!symbol||!Number.isFinite(bid)||bid<=0||!Number.isFinite(ask)||ask<bid)continue;
          next.set(symbol,{
            bidPrice:row.bidPrice,askPrice:row.askPrice,
            bidQty:row.bidQty??null,askQty:row.askQty??null,
            source:'BINANCE_PUBLIC_REST_BOOK_TICKER',
            asOf:Number(response?.receivedAt)||this.clock()
          });
        }
        const checkedAt=Number(response?.receivedAt)||this.clock();
        this.marketWideBookTickerStats={
          status:next.size?'AVAILABLE':'NO_VALID_ROWS',response_rows:raw.length,valid_rows:next.size,
          checked_at_ms:checkedAt,source:String(response?.source||'BINANCE_PUBLIC_REST_BOOK_TICKER').slice(0,60),
          error_code:null
        };
        if(next.size){
          this.marketWideBookTickerCache=next;
          this.marketWideBookTickerAt=checkedAt;
          return next;
        }
      }catch(error){
        this.marketWideBookTickerStats={
          status:'FAILED',response_rows:0,valid_rows:0,checked_at_ms:this.clock(),
          error_code:String(error?.code||'REQUEST_FAILED').slice(0,80)
        };
        this.noteError(error,'market-wide-book-ticker');
      }
      return this.marketWideBookTickerAt>0&&this.clock()-this.marketWideBookTickerAt<=60_000
        ?this.marketWideBookTickerCache:new Map();
    })().finally(()=>{if(this.marketWideBookTickerTask===task)this.marketWideBookTickerTask=null;});
    this.marketWideBookTickerTask=task;
    return task;
  }
  updateFastState(row){
    const now=this.clock(),history=this.fastState.get(row.symbol)||[],prev=history.at(-1),prev2=history.at(-2);
    const priceChange=prev?.price>0?((row.lastPrice/prev.price)-1)*100:0;
    const prevChange=prev2?.price>0&&prev?.price>0?((prev.price/prev2.price)-1)*100:0;
    const acceleration=priceChange-prevChange;
    const qDelta=prev?row.quoteVolume24h-prev.quote:0;
    const tDelta=prev?row.tradeCount24h-prev.trades:0;
    const qHistory=history.slice(-10).map(x=>x.qDelta).filter(x=>Number.isFinite(x)&&x>0);
    const tHistory=history.slice(-10).map(x=>x.tDelta).filter(x=>Number.isFinite(x)&&x>0);
    const qBase=median(qHistory),tBase=median(tHistory);
    const volumeRatio=Number.isFinite(qBase)&&qBase>0?Math.max(0,qDelta)/qBase:null;
    const tradeRatio=Number.isFinite(tBase)&&tBase>0?Math.max(0,tDelta)/tBase:null;
    const fast={price_change_pct:priceChange,price_acceleration_pct:acceleration,volume_delta_quote:qDelta,trade_delta:tDelta,volume_accel_ratio:volumeRatio,trade_accel_ratio:tradeRatio,at:now,warmed_up:Boolean(prev)};
    if(isFastActivityShockCandidate(row,fast,this.config)||isFastEarlyWatchCandidate(row,fast,this.config))this.fastShockPendingUntil.set(row.symbol,now+Math.max(Number(this.config.fastShockHoldMs??8*60*1000),Number(this.config.pollMs||45000)*2));
    for(const [symbol,until] of this.fastShockPendingUntil)if(Number(until)<=now)this.fastShockPendingUntil.delete(symbol);
    history.push({price:row.lastPrice,quote:row.quoteVolume24h,trades:row.tradeCount24h,qDelta,tDelta,priceChange,at:now});
    while(history.length>20)history.shift();
    this.fastState.set(row.symbol,history);
    return fast;
  }
  selectMicro(rows,fastBySymbol,cycle=0){
    const currentCycle=Math.max(0,Math.trunc(Number(cycle)||0));
    const selectionAt=this.clock();
    // Benchmark, wrapped, pegged and tokenized-equity symbols remain in market
    // coverage but must not consume the limited directional-altcoin scan capacity.
    const all=(rows||[]).filter(row=>row&&row.symbol&&isDirectionalCandidateSymbol(row.symbol)).map(row=>{
      const fast=fastBySymbol.get(row.symbol)||{};
      const quiet=quietCandidateScore(row,fast,this.config);
      const fastScore=fastCandidateScore(row,fast,this.config);
      const key=String(row.symbol).toUpperCase();
      const lastCycle=this.lastMicroScanCycleBySymbol.get(key);
      const lastAt=this.scheduler.lastScanAt('MICRO',key),queuedAt=this.scheduler.queueStartedAt('MICRO',key);
      // The durable Scan Journey cycle ledger is also a source of truth when the
      // bounded scheduler-event tail no longer contains a symbol's old STARTED event.
      const neverScanned=lastAt===null&&lastCycle===undefined;
      const elapsedSinceScan=lastAt!==null?Math.max(0,selectionAt-lastAt):
        (lastCycle===undefined?Number.MAX_SAFE_INTEGER:Math.max(0,currentCycle-lastCycle)*Math.max(1,Number(this.config.pollMs)||45000));
      const queueAge=queuedAt===null?Math.max(0,selectionAt-Number(this.firstEligibleAtBySymbol.get(key)||selectionAt)):Math.max(0,selectionAt-queuedAt);
      const deepCycle=this.lastDeepScanCycleBySymbol.get(key);
      const deepAt=Number(this.lastDeepAtBySymbol.get(key)||0);
      // Scheduler STARTED events track attempts, not successful Deep evidence.
      // Only the durable completed-cycle map/timestamp can close a never-Deep gap.
      const hasDeepScan=deepCycle!==undefined||deepAt>0;
      const neverDeepScanned=!hasDeepScan;
      const firstEligibleAt=Number(this.firstEligibleAtBySymbol.get(key)||selectionAt);
      const deepWaitAgeMs=neverDeepScanned?Math.max(0,selectionAt-firstEligibleAt):
        (deepAt>0?Math.max(0,selectionAt-deepAt):
          Math.max(0,currentCycle-Number(deepCycle||currentCycle))*Math.max(1,Number(this.config.pollMs)||45000));
      const rotation=((symbolHash(row.symbol)+Math.imul(currentCycle,2654435761))>>>0)/4294967296;
      const rotationAge=lastCycle===undefined?Number.MAX_SAFE_INTEGER:Math.max(0,currentCycle-lastCycle);
      return {...row,fast,
        _microPreScore:fastScore*.55+(quiet??0)*.45,
        _quietScore:quiet??-1,_quietEligible:isQuietEarlyCandidate(row,fast,this.config),
        _exceptional:isExceptionalMicroCandidate(row,fast,this.config)||isFastActivityShockCandidate(row,fast,this.config)||
          isFastEarlyWatchCandidate(row,fast,this.config)||
          fast?.market_wide_event_driven_breakout?.needs_micro_confirmation===true||
          Number(this.fastShockPendingUntil.get(key)||0)>this.clock(),
        _lastActuallyScannedAt:lastAt,_neverScanned:neverScanned,_neverDeepScanned:neverDeepScanned,
        _deepWaitAgeMs:deepWaitAgeMs,_queueAgeMs:queueAge,
        _rotationAgeMs:elapsedSinceScan,_rotation:rotation,_rotationAge:rotationAge};
    });
    const n=Math.max(1,Math.trunc(this.config.microScanCandidates||36));
    const target=Math.min(n,new Set(all.map(x=>String(x.symbol).toUpperCase())).size);
    if(!target)return [];
    // Cap quiet slots, preserve explicit rotation, and always leave at least
    // two slots for score/event candidates even as configurable reserves grow.
    const requestedQuiet=Math.max(0,Math.trunc(this.config.quietReserve??4));
    const requestedRotation=Math.max(0,Math.trunc(this.config.rotationReserve??3));
    const quietCap=target>1?Math.floor(target/3):0;
    const q=Math.min(requestedQuiet,quietCap,Math.max(0,target-1));
    const requestedExceptionSlots=Math.max(0,Math.trunc(this.config.exceptionalRotationBypassSlots??2));
    // Scale the reserved core to the batch size; five Micro slots are available
    // on the production 18-slot batch without starving smaller configured batches.
    const reservedExceptionSlots=Math.min(requestedExceptionSlots,Math.max(2,Math.floor(target*.35)));
    const coreReserve=Math.max(3,reservedExceptionSlots+2);
    const rotationCap=Math.max(0,target-q-(target>=6?coreReserve:2));
    const r=Math.min(requestedRotation,rotationCap);
    const core=target-q-r;
    // First-pass Deep coverage outranks another scan of a coin already completed.
    // Once fewer than one full Micro batch remains unscanned, include the whole
    // candidate set and rank by the oldest successful Deep timestamp / queue wait.
    const neverDeepPool=all.filter(x=>x._neverDeepScanned);
    const selectionPool=neverDeepPool.length>=target?neverDeepPool:all;
    // Only first-pass / oldest-Deep wait belongs here. Keep lane-specific score,
    // quiet-base and event ranking as the next comparator in each selector lane.
    const deepWaitOrder=(a,b)=>Number(b._neverDeepScanned)-Number(a._neverDeepScanned)||
      b._deepWaitAgeMs-a._deepWaitAgeMs;
    const byScore=[...selectionPool].sort((a,b)=>deepWaitOrder(a,b)||b._microPreScore-a._microPreScore||a.symbol.localeCompare(b.symbol));
    const byQuiet=selectionPool.filter(x=>x._quietEligible).sort((a,b)=>
      deepWaitOrder(a,b)||(absolute24hMove(a)??Infinity)-(absolute24hMove(b)??Infinity)||
      b._quietScore-a._quietScore||a.symbol.localeCompare(b.symbol));
    // Every selector lane respects the first-Deep backlog. After that backlog is
    // exhausted, the same ordering pays down the oldest successful-Deep wait.
    const byRotation=[...selectionPool].sort((a,b)=>deepWaitOrder(a,b)||
      Number(b._neverScanned)-Number(a._neverScanned)||
      b._queueAgeMs-a._queueAgeMs||b._rotationAgeMs-a._rotationAgeMs||
      b._rotationAge-a._rotationAge||a._rotation-b._rotation||a.symbol.localeCompare(b.symbol));
    const byExceptional=selectionPool.filter(x=>x._exceptional).sort((a,b)=>
      deepWaitOrder(a,b)||b._microPreScore-a._microPreScore||b._rotationAge-a._rotationAge||a.symbol.localeCompare(b.symbol));
    const selected=[],seen=new Set();
    const exceptionSlots=Math.min(core,requestedExceptionSlots);
    takeUniqueLane(selected,seen,byExceptional,exceptionSlots,'exceptional');
    takeUniqueLane(selected,seen,byScore,Math.max(0,core-selected.length),'score');
    takeUniqueLane(selected,seen,byQuiet,q,'quiet');
    takeUniqueLane(selected,seen,byRotation,r,'rotation');
    takeUniqueLane(selected,seen,byScore,target-selected.length,'fill_score');
    takeUniqueLane(selected,seen,byQuiet,target-selected.length,'fill_quiet');
    takeUniqueLane(selected,seen,byRotation,target-selected.length,'fill_rotation');
    takeUniqueLane(selected,seen,selectionPool,target-selected.length,'fill_any');
    for(const item of selected)this.lastMicroScanCycleBySymbol.set(selectionSymbol(item),currentCycle);
    trimCycleMemory(this.lastMicroScanCycleBySymbol);
    return selected.slice(0,target);
  }
  selectDeepFromMicro(results,cycle=0){
    const currentCycle=Math.max(0,Math.trunc(Number(cycle)||0));
    const selectionAt=this.clock();
    const observedValid=(results||[]).filter(x=>x&&!x.failed&&selectionSymbol(x)&&
      isDirectionalCandidateSymbol(selectionSymbol(x))&&x.micro_fingerprint?.score!=null&&hasFiniteNumber(x.micro_fingerprint.score));
    // Under-floor observations must earn Deep capacity with real closed-candle
    // participation. Keep only the strongest single qualified burst in this batch;
    // unqualified under-floor rows cannot slip back in through score/quiet/rotation fill lanes.
    const underfloorDeepWatchSymbols=new Set(observedValid
      .filter(x=>isQualifiedUnderfloorDeepWatch(x,this.config))
      .sort((a,b)=>Number(b.micro_fingerprint?.score??-1)-Number(a.micro_fingerprint?.score??-1)||
        selectionSymbol(a).localeCompare(selectionSymbol(b)))
      .slice(0,1).map(selectionSymbol));
    const valid=observedValid.filter(x=>x?.row?._low_liquidity_burst_bypass!==true||
      underfloorDeepWatchSymbols.has(selectionSymbol(x)));
    const configuredTarget=Math.max(1,Math.trunc(this.config.deepCandidates||18));
    const previousCycleDuration=Number(this.lastCoverage?.scan_duration_ms);
    const n=adaptiveRadar8DeepCandidateTarget(configuredTarget,Number.isFinite(previousCycleDuration)?previousCycleDuration:null);
    this.lastDeepCandidateTarget={configured:configuredTarget,effective:n,previous_cycle_duration_ms:Number.isFinite(previousCycleDuration)?previousCycleDuration:null};
    const target=Math.min(n,new Set(valid.map(selectionSymbol)).size);
    if(!target)return [];
    // Cap quiet slots, preserve explicit rotation, and keep score/event capacity.
    const requestedQuiet=Math.max(0,Math.trunc(this.config.quietReserve??4));
    const requestedRotation=Math.max(0,Math.trunc(this.config.rotationReserve??3));
    const quietCap=target>1?Math.floor(target/3):0;
    const q=Math.min(requestedQuiet,quietCap,Math.max(0,target-1));
    // Reserve fixed score/event capacity without letting the event-bypass setting
    // starve the oldest/never-deep-scanned rotation lane as the batch grows.
    const coreReserve=target>=8?4:target>=6?3:2;
    const rotationCap=Math.max(0,target-q-coreReserve);
    const r=Math.min(requestedRotation,rotationCap);
    const core=target-q-r;
    const deepPriorityState=item=>{
      const symbol=selectionSymbol(item),lastCycle=this.lastDeepScanCycleBySymbol.get(symbol);
      const deepAt=Number(this.lastDeepAtBySymbol.get(symbol)||0);
      const never=lastCycle===undefined&&!(deepAt>0);
      const firstEligibleAt=Number(this.firstEligibleAtBySymbol.get(symbol)||selectionAt);
      const wait=never?Math.max(0,selectionAt-firstEligibleAt):
        (deepAt>0?Math.max(0,selectionAt-deepAt):
          Math.max(0,currentCycle-Number(lastCycle||currentCycle))*Math.max(1,Number(this.config.pollMs)||45000));
      return {never,wait};
    };
    const deepPriorityOrder=(a,b)=>{
      const left=deepPriorityState(a),right=deepPriorityState(b);
      return Number(right.never)-Number(left.never)||right.wait-left.wait;
    };
    const byScore=[...valid].sort((a,b)=>deepPriorityOrder(a,b)||
      Number(b.micro_fingerprint?.score??-1)-Number(a.micro_fingerprint?.score??-1)||
      selectionSymbol(a).localeCompare(selectionSymbol(b)));
    const byQuiet=valid.map(item=>({...item,_quietScore:quietDeepRank(item,this.config)}))
      .filter(item=>item._quietScore!==null)
      .sort((a,b)=>deepPriorityOrder(a,b)||
        (absolute24hMove(a.row)??Infinity)-(absolute24hMove(b.row)??Infinity)||
        b._quietScore-a._quietScore||selectionSymbol(a).localeCompare(selectionSymbol(b)));
    const byRotation=[...valid].map(item=>{
      const symbol=selectionSymbol(item),lastCycle=this.lastDeepScanCycleBySymbol.get(symbol);
      const lastAt=this.scheduler.lastScanAt('DEEP',symbol),queuedAt=this.scheduler.queueStartedAt('DEEP',symbol);
      const deepAt=Number(this.lastDeepAtBySymbol.get(symbol)||0);
      // A persisted STARTED event can be from a failed/partial attempt. Do not let
      // it satisfy the never-successfully-deep-scanned fairness requirement.
      const hasDeepScan=lastCycle!==undefined||deepAt>0;
      const neverScanned=!hasDeepScan;
      const firstEligibleAt=Number(this.firstEligibleAtBySymbol.get(symbol)||selectionAt);
      const deepWaitAgeMs=neverScanned?Math.max(0,selectionAt-firstEligibleAt):
        (deepAt>0?Math.max(0,selectionAt-deepAt):
          Math.max(0,currentCycle-Number(lastCycle||currentCycle))*Math.max(1,Number(this.config.pollMs)||45000));
      return {...item,_lastActuallyScannedAt:lastAt,_neverScanned:neverScanned,_deepWaitAgeMs:deepWaitAgeMs,
        _rotationAgeMs:lastAt!==null?Math.max(0,selectionAt-lastAt):(deepAt>0?Math.max(0,selectionAt-deepAt):deepWaitAgeMs),
        _queueAgeMs:queuedAt===null?Math.max(0,selectionAt-firstEligibleAt):Math.max(0,selectionAt-queuedAt),
        _rotationAge:lastCycle===undefined?Number.MAX_SAFE_INTEGER:Math.max(0,currentCycle-lastCycle),
        _rotation:((symbolHash(symbol)+Math.imul(currentCycle,2654435761))>>>0)};
    }).sort((a,b)=>Number(b._neverScanned)-Number(a._neverScanned)||b._deepWaitAgeMs-a._deepWaitAgeMs||
      b._rotationAgeMs-a._rotationAgeMs||b._queueAgeMs-a._queueAgeMs||
      b._rotationAge-a._rotationAge||a._rotation-b._rotation||selectionSymbol(a).localeCompare(selectionSymbol(b)));
    const byExceptional=valid.filter(x=>underfloorDeepWatchSymbols.has(selectionSymbol(x))||
      isExceptionalDeepCandidate(x,this.config)).sort((a,b)=>
        Number(underfloorDeepWatchSymbols.has(selectionSymbol(b)))-Number(underfloorDeepWatchSymbols.has(selectionSymbol(a)))||
        deepBurstPriority(b,selectionAt)-deepBurstPriority(a,selectionAt)||
        deepPriorityOrder(a,b)||
        Number(b.micro_fingerprint?.score??-1)-Number(a.micro_fingerprint?.score??-1)||
        selectionSymbol(a).localeCompare(selectionSymbol(b)));
    const selected=[],seen=new Set();
    const configuredExceptionSlots=Math.max(0,Math.trunc(this.config.exceptionalRotationBypassSlots??2));
    let exceptionSlots=Math.min(core,configuredExceptionSlots),quietSlots=q,rotationSlots=r,scoreSlots=core;
    // When at least two independent fast events are present, shrink the quiet
    // reserve for this cycle so a three-symbol Deep budget can confirm two bursts
    // and still preserve one rotation slot for symbols not previously Deep-scanned.
    if(byExceptional.length>=2&&configuredExceptionSlots>0&&target>=3){
      const maxEventSlots=target>=6?Math.min(configuredExceptionSlots,Math.max(2,Math.floor(target*.35))):
        target>=4?Math.min(configuredExceptionSlots,target-2):Math.min(configuredExceptionSlots,target-1);
      exceptionSlots=Math.min(byExceptional.length,maxEventSlots);
      const remaining=Math.max(0,target-exceptionSlots);
      quietSlots=Math.min(q,Math.floor(remaining/3));
      // For Deep batches of four or more, reserve one score-ranked slot even
      // when multiple burst events arrive together; use the rest for fair rotation.
      const scoreReserve=target>=4?1:0;
      rotationSlots=Math.min(Math.max(r,1),Math.max(0,remaining-quietSlots-scoreReserve));
      scoreSlots=Math.max(0,remaining-quietSlots-rotationSlots);
    }
    const exceptionalSelected=takeUniqueLane(selected,seen,byExceptional,exceptionSlots,'exceptional');
    // When fewer than two exceptional candidates arrive, each actual event slot
    // replaces a score slot. Otherwise the old arithmetic overfilled the batch
    // and the final slice silently discarded the fair-rotation slot.
    if(byExceptional.length<2)scoreSlots=Math.max(0,scoreSlots-exceptionalSelected);
    takeUniqueLane(selected,seen,byScore,Math.max(0,scoreSlots-selected.filter(x=>x._selection_lane==='score').length),'score');
    takeUniqueLane(selected,seen,byQuiet,quietSlots,'quiet');
    takeUniqueLane(selected,seen,byRotation,rotationSlots,'rotation');
    takeUniqueLane(selected,seen,byScore,target-selected.length,'fill_score');
    takeUniqueLane(selected,seen,byQuiet,target-selected.length,'fill_quiet');
    takeUniqueLane(selected,seen,byRotation,target-selected.length,'fill_rotation');
    takeUniqueLane(selected,seen,valid,target-selected.length,'fill_any');
    for(const item of selected)this.lastDeepScanCycleBySymbol.set(selectionSymbol(item),currentCycle);
    trimCycleMemory(this.lastDeepScanCycleBySymbol);
    return selected.slice(0,target);
  }
  getLocalFiveMinuteWindow(symbol,now=this.clock()){
    const key=String(symbol||'').trim().toUpperCase(),entry=this.microFiveMinuteWindowCache.get(key);
    if(!entry)return null;
    const usable=usableLocalFiveMinuteSeries(entry,now,this.config.fiveMinuteKlines,this.config.freshness5mMs);
    if(!usable){this.microFiveMinuteWindowCache.delete(key);return null;}
    this.microFiveMinuteWindowCache.delete(key);this.microFiveMinuteWindowCache.set(key,entry);
    return usable;
  }
  rememberLocalFiveMinuteWindow(symbol,candles,source,now=this.clock()){
    const key=String(symbol||'').trim().toUpperCase();
    const limit=Math.max(1,Math.trunc(Number(this.config.fiveMinuteKlines)||180));
    const closedRows=(Array.isArray(candles)?candles:[]).filter(row=>row?.closed===true).slice(-limit);
    if(!key||closedRows.length<limit)return false;
    const entry={candles:closedRows,source:String(source||closedRows.at(-1)?.source||'BINANCE_PUBLIC_REST'),
      latestCloseTime:Number(closedRows.at(-1)?.closeTime),cachedAt:now};
    if(!usableLocalFiveMinuteSeries(entry,now,limit,this.config.freshness5mMs))return false;
    this.microFiveMinuteWindowCache.delete(key);this.microFiveMinuteWindowCache.set(key,entry);
    while(this.microFiveMinuteWindowCache.size>RADAR8_MICRO_5M_CACHE_MAX_WINDOWS){
      const oldest=this.microFiveMinuteWindowCache.keys().next();if(oldest.done)break;this.microFiveMinuteWindowCache.delete(oldest.value);
    }
    return true;
  }
  pruneCandleWindowCaches(now=this.clock()){
    const steps={'15m':15*60*1000,'1h':60*60*1000,'4h':4*60*60*1000};
    const freshness={'15m':Number(this.config.freshness15mMs)||20*60*1000,
      '1h':Number(this.config.freshness1hMs)||75*60*1000,'4h':Number(this.config.freshness4hMs)||5*60*60*1000};
    let deepRemoved=0,micro5mRemoved=0;
    for(const [key,entry] of this.deepCandleWindowCache){
      const [,interval]=String(key).split(':'),step=steps[interval];
      const expectedClose=step?Math.floor(now/step)*step-1:null;
      if(!step||!entry||Number(entry.latestCloseTime)!==expectedClose||!Array.isArray(entry.candles)||
        !entry.candles.length||now-Number(entry.latestCloseTime)>Math.max(step,freshness[interval])){
        this.deepCandleWindowCache.delete(key);deepRemoved++;
      }
    }
    while(this.deepCandleWindowCache.size>RADAR8_DEEP_CANDLE_CACHE_MAX_WINDOWS){
      const oldest=this.deepCandleWindowCache.keys().next();if(oldest.done)break;this.deepCandleWindowCache.delete(oldest.value);deepRemoved++;
    }
    const expectedFiveMinuteClose=Math.floor(now/FIVE_MINUTE_MS)*FIVE_MINUTE_MS-1;
    for(const [symbol,entry] of this.microFiveMinuteWindowCache){
      if(!entry||Number(entry.latestCloseTime)!==expectedFiveMinuteClose||!Array.isArray(entry.candles)||
        entry.candles.length<Math.max(1,Math.trunc(Number(this.config.fiveMinuteKlines)||180))||
        now-Number(entry.latestCloseTime)>Math.max(FIVE_MINUTE_MS,Number(this.config.freshness5mMs)||8*60*1000)){
        this.microFiveMinuteWindowCache.delete(symbol);micro5mRemoved++;
      }
    }
    while(this.microFiveMinuteWindowCache.size>RADAR8_MICRO_5M_CACHE_MAX_WINDOWS){
      const oldest=this.microFiveMinuteWindowCache.keys().next();if(oldest.done)break;this.microFiveMinuteWindowCache.delete(oldest.value);micro5mRemoved++;
    }
    return {deep_removed:deepRemoved,micro_5m_removed:micro5mRemoved,
      deep_entries:this.deepCandleWindowCache.size,micro_5m_entries:this.microFiveMinuteWindowCache.size};
  }
  trimLowMomentumCandleWindows(now=this.clock()){
    const activeSymbols=new Set((this.universe||[])
      .map(symbol=>String(symbol||'').trim().toUpperCase()).filter(Boolean));
    if(activeSymbols.size===0)return {
      skipped:true,reason:'AUTHORITATIVE_SPOT_UNIVERSE_UNAVAILABLE',
      cached_symbols_evaluated:0,inactive_symbols_removed:0,low_momentum_symbols_removed:0,
      deep_windows_removed:0,micro_5m_windows_removed:0,candle_rows_released:0
    };
    const cachedSymbols=new Set([
      ...[...this.deepCandleWindowCache.keys()].map(key=>String(key).split(':')[0].trim().toUpperCase()),
      ...[...this.microFiveMinuteWindowCache.keys()].map(symbol=>String(symbol).trim().toUpperCase())
    ].filter(Boolean));
    const lowMomentumSymbols=new Set();
    let inactiveSymbolsRemoved=0;
    const isLowMomentum=(symbol)=>{
      if(!activeSymbols.has(symbol))return false;
      if(Number(this.fastShockPendingUntil.get(symbol)||0)>Number(now))return false;
      const lastMicro=Number(this.lastMicroScanCycleBySymbol.get(symbol)||0);
      const lastDeep=Number(this.lastDeepScanCycleBySymbol.get(symbol)||0);
      const lastScanned=Math.max(lastMicro,lastDeep);
      if(lastScanned>0&&this.scans-lastScanned<=2)return false;
      const history=this.fastState.get(symbol);
      if(!Array.isArray(history)||history.length<8)return false;
      const recent=history.slice(-3),baseline=history.slice(-8,-3);
      if(recent.length!==3||baseline.length!==5)return false;
      const finiteValues=(rows,key)=>rows.map(row=>Number(row?.[key]));
      const recentMove=finiteValues(recent,'priceChange');
      const baselineQuotes=finiteValues(baseline,'qDelta');
      const baselineTrades=finiteValues(baseline,'tDelta');
      const recentQuotes=finiteValues(recent,'qDelta');
      const recentTrades=finiteValues(recent,'tDelta');
      if([...recentMove,...baselineQuotes,...baselineTrades,...recentQuotes,...recentTrades].some(v=>!Number.isFinite(v)))return false;
      const quoteBase=median(baselineQuotes),tradeBase=median(baselineTrades);
      const quoteRecent=median(recentQuotes),tradeRecent=median(recentTrades);
      // Require a real activity baseline. Unknown/flat counters never qualify for
      // pruning, and a growing quote/trade delta keeps a quiet-base candidate warm.
      if(!(quoteBase>0)||!(tradeBase>0)||quoteRecent===null||tradeRecent===null)return false;
      const priceQuiet=recentMove.every(change=>Math.abs(change)<=0.025);
      const volumeNotGrowing=quoteRecent<=quoteBase*1.05;
      const tradesNotGrowing=tradeRecent<=tradeBase*1.05;
      return priceQuiet&&volumeNotGrowing&&tradesNotGrowing;
    };
    for(const symbol of cachedSymbols){
      if(!activeSymbols.has(symbol)){
        inactiveSymbolsRemoved++;
        continue;
      }
      if(isLowMomentum(symbol))lowMomentumSymbols.add(symbol);
    }
    let deepWindowsRemoved=0,micro5mWindowsRemoved=0,candleRowsReleased=0;
    for(const [key,entry] of this.deepCandleWindowCache){
      const symbol=String(key).split(':')[0].trim().toUpperCase();
      if(!activeSymbols.has(symbol)||lowMomentumSymbols.has(symbol)){
        candleRowsReleased+=Array.isArray(entry?.candles)?entry.candles.length:0;
        this.deepCandleWindowCache.delete(key);
        deepWindowsRemoved++;
      }
    }
    for(const [symbol,entry] of this.microFiveMinuteWindowCache){
      const normalized=String(symbol||'').trim().toUpperCase();
      if(!activeSymbols.has(normalized)||lowMomentumSymbols.has(normalized)){
        candleRowsReleased+=Array.isArray(entry?.candles)?entry.candles.length:0;
        this.microFiveMinuteWindowCache.delete(symbol);
        micro5mWindowsRemoved++;
      }
    }
    const rssBeforePressureTrim=currentRadar8RssBytes();
    const memoryPressure=radar8MemoryConcurrencyCap(rssBeforePressureTrim);
    const deepCacheTarget=memoryPressure===2?64:memoryPressure===3?96:RADAR8_DEEP_CANDLE_CACHE_MAX_WINDOWS;
    const microCacheTarget=memoryPressure===2?24:memoryPressure===3?48:RADAR8_MICRO_5M_CACHE_MAX_WINDOWS;
    while(this.deepCandleWindowCache.size>deepCacheTarget){
      const oldest=this.deepCandleWindowCache.keys().next();
      if(oldest.done)break;
      const entry=this.deepCandleWindowCache.get(oldest.value);
      candleRowsReleased+=Array.isArray(entry?.candles)?entry.candles.length:0;
      this.deepCandleWindowCache.delete(oldest.value);
      deepWindowsRemoved++;
    }
    while(this.microFiveMinuteWindowCache.size>microCacheTarget){
      const oldest=this.microFiveMinuteWindowCache.keys().next();
      if(oldest.done)break;
      const entry=this.microFiveMinuteWindowCache.get(oldest.value);
      candleRowsReleased+=Array.isArray(entry?.candles)?entry.candles.length:0;
      this.microFiveMinuteWindowCache.delete(oldest.value);
      micro5mWindowsRemoved++;
    }
    return {
      skipped:false,cached_symbols_evaluated:cachedSymbols.size,
      inactive_symbols_removed:inactiveSymbolsRemoved,
      low_momentum_symbols_removed:lowMomentumSymbols.size,
      deep_windows_removed:deepWindowsRemoved,
      micro_5m_windows_removed:micro5mWindowsRemoved,
      memory_pressure_cap:memoryPressure,
      deep_cache_target:deepCacheTarget,
      micro_5m_cache_target:microCacheTarget,
      rss_before_pressure_trim_bytes:rssBeforePressureTrim,
      candle_rows_released:candleRowsReleased
    };
  }
  async microScan(row,fast,btcFiveMinute){
    const now=this.clock();
    const cachedFive=usableCachedFiveMinuteSeries(
      this.marketWideKlineCache,row.symbol,now,this.config.fiveMinuteKlines,this.config.freshness5mMs
    );
    const localFive=cachedFive?null:this.getLocalFiveMinuteWindow(row.symbol,now);
    const reusableFive=cachedFive||localFive;
    const oneMinutePromise=withRetry(
      ()=>this.rest.klines(row.symbol,'1m',{limit:this.config.oneMinuteKlines}),
      {attempts:this.config.retryAttempts,baseMs:this.config.retryBaseMs,maxBackoffMs:this.config.maxBackoffMs,sleepFn:sleep}
    );
    const fiveMinutePromise=reusableFive
      ? Promise.resolve(reusableFive)
      : withRetry(
          // One extra row retains the requested count of CLOSED candles when the
          // exchange response also includes the currently open 5m candle.
          ()=>this.rest.klines(row.symbol,'5m',{limit:this.config.fiveMinuteKlines+1}),
          {attempts:this.config.retryAttempts,baseMs:this.config.retryBaseMs,maxBackoffMs:this.config.maxBackoffMs,sleepFn:sleep}
        );
    const [m1,m5]=await Promise.all([oneMinutePromise,fiveMinutePromise]);
    if(!reusableFive)this.rememberLocalFiveMinuteWindow(row.symbol,m5.candles,m5.source,this.clock());
    // Accept either an already-resolved context array (tests/callers) or a shared
    // in-flight BTC context promise so candle reads overlap without losing BTC-relative scoring.
    const btcRows=await Promise.resolve(btcFiveMinute);
    return {
      row,fast,oneMinute:m1.candles,fiveMinute:m5.candles,
      five_minute_cache_hit:Boolean(reusableFive),
      five_minute_cache_tier:cachedFive?'MARKET_WIDE':localFive?'RADAR8_LOCAL':reusableFive?'CACHE':'REST',
      five_minute_cache_source:reusableFive?.source||null,
      micro_fingerprint:buildMicroFingerprint({oneMinute:m1.candles,fiveMinute:m5.candles,btcFiveMinute:btcRows,ticker:row,now:this.clock(),config:this.config}),
      source:sourceList([m1.source,m5.source])
    };
  }

  async deepTimeframeKlines(symbol,interval,limit,freshnessMs){
    const steps={'15m':15*60*1000,'1h':60*60*1000,'4h':4*60*60*1000};
    const step=steps[interval],normalizedSymbol=String(symbol||'').trim().toUpperCase();
    if(!step)return withRetry(()=>this.rest.klines(normalizedSymbol,interval,{limit}),
      {attempts:this.config.retryAttempts,baseMs:this.config.retryBaseMs,maxBackoffMs:this.config.maxBackoffMs,sleepFn:sleep});
    const requested=Math.max(1,Math.trunc(Number(limit)||1));
    const key=normalizedSymbol+':'+interval+':'+requested,now=this.clock();
    const expectedClose=Math.floor(now/step)*step-1;
    const cached=this.deepCandleWindowCache.get(key);
    if(cached&&cached.latestCloseTime===expectedClose&&now-expectedClose<=Math.max(step,Number(freshnessMs)||step)&&
      Array.isArray(cached.candles)&&cached.candles.length>=Math.max(1,requested-1)&&
      cached.candles.every(c=>c?.closed===true&&Number(c.closeTime)<=now&&
        String(c.source||'').startsWith('BINANCE_PUBLIC_'))&&
      validateSeries(cached.candles,interval).valid&&!futureIssues(cached.candles,now).length){
      this.deepCandleWindowCache.delete(key);this.deepCandleWindowCache.set(key,cached);
      this.deepCandleCacheHitTotal++;
      return {candles:cached.candles,source:cached.source,receivedAt:now,cache_hit:true};
    }
    if(cached)this.deepCandleWindowCache.delete(key);
    this.deepCandleCacheMissTotal++;
    const response=await withRetry(()=>this.rest.klines(normalizedSymbol,interval,{limit:requested}),
      {attempts:this.config.retryAttempts,baseMs:this.config.retryBaseMs,maxBackoffMs:this.config.maxBackoffMs,sleepFn:sleep});
    const completedAt=this.clock(),rows=closed(response?.candles||[],completedAt);
    const latest=rows.at(-1)||null,expectedAtCompletion=Math.floor(completedAt/step)*step-1;
    const cacheable=latest&&Number(latest.closeTime)===expectedAtCompletion&&
      completedAt-Number(latest.closeTime)<=Math.max(step,Number(freshnessMs)||step)&&
      rows.length>=Math.max(1,requested-1)&&rows.every(c=>c?.closed===true&&
        Number(c.closeTime)<=completedAt&&String(c.source||'').startsWith('BINANCE_PUBLIC_'))&&
      validateSeries(rows,interval).valid&&!futureIssues(rows,completedAt).length;
    if(cacheable){
      this.deepCandleWindowCache.set(key,{candles:rows,source:response.source||rows.at(-1)?.source||'BINANCE_PUBLIC_REST',
        latestCloseTime:Number(latest.closeTime),cachedAt:completedAt});
      // At most 128 symbol/timeframe windows remain resident; oldest entries are
      // evicted first so this cache cannot grow with the life of the service.
      while(this.deepCandleWindowCache.size>RADAR8_DEEP_CANDLE_CACHE_MAX_WINDOWS){
        const oldest=this.deepCandleWindowCache.keys().next();
        if(oldest.done)break;
        this.deepCandleWindowCache.delete(oldest.value);
      }
    }
    return {...response,cache_hit:false};
  }
  async deepScan(row,fast,marketContext,micro,onClosedCandles=null){
    const cfg=this.config,series={'1m':micro.oneMinute,'5m':micro.fiveMinute},sources=[micro.source];
    // Closed higher-timeframe windows are reused only until a new Binance candle
    // closes. The newest closed timestamp is checked against the UTC interval edge;
    // depth remains live because order-book liquidity can change between cycles.
    const tradeFlowAsOf=this.clock();
    // Optional recent trade microstructure is fetched separately from Klines. If
    // the public endpoint fails or is stale, candle-based evidence still runs.
    const liveTradesTask=cfg.liveAggTradesEnabled===false
      ?Promise.resolve({data:[],source:'LIVE_AGG_TRADES_DISABLED'})
      :(async()=>{
        try{
          return await this.rest.request('/api/v3/aggTrades',{
            symbol:row.symbol,startTime:tradeFlowAsOf-(Number(cfg.liveAggTradeLookbackMs)||10*60_000),
            endTime:tradeFlowAsOf,limit:1000
          });
        }catch(error){
          this.noteError(error,'live-agg-trades');
          return {data:[],source:'BINANCE_PUBLIC_REST_AGG_TRADES_UNAVAILABLE',error:String(error?.message??error)};
        }
      })();
    const [r15,r1h,r4h,dd,ag]=await Promise.all([
      this.deepTimeframeKlines(row.symbol,'15m',cfg.fifteenMinuteKlines,cfg.freshness15mMs),
      this.deepTimeframeKlines(row.symbol,'1h',cfg.oneHourKlines,cfg.freshness1hMs),
      this.deepTimeframeKlines(row.symbol,'4h',cfg.fourHourKlines,cfg.freshness4hMs),
      withRetry(()=>this.rest.depth(row.symbol,100),{attempts:cfg.retryAttempts,baseMs:cfg.retryBaseMs,maxBackoffMs:cfg.maxBackoffMs,sleepFn:sleep}),
      liveTradesTask
    ]);
    series['15m']=r15.candles;series['1h']=r1h.candles;series['4h']=r4h.candles;
    sources.push(r15.source,r1h.source,r4h.source,dd.source,ag.source);
    const candleAsOf=this.clock();
    if(typeof onClosedCandles==='function')onClosedCandles(Object.fromEntries(
      Object.entries(series).map(([tf,rows])=>[tf,closedCandleSnapshot(closed(rows,candleAsOf),candleAsOf)])
    ));
    return buildEarlyExpansionEvidence({series,ticker:row,depth:dd.data,
      liveAggTrades:Array.isArray(ag?.data)?ag.data:[],marketContext,fastContext:fast,
      now:candleAsOf,config:cfg,historicalReplay:false,sourceList:sources});
  }
  cleanupRuntimeRingBuffers(now=this.clock()){
    const activeSymbols=new Set((this.universe||[]).map(symbol=>String(symbol||'').trim().toUpperCase()).filter(Boolean));
    let removedInactiveEntries=0;
    // An empty universe means exchangeInfo has not been successfully restored yet.
    // In that state, preserve rehydrated fairness/alert state rather than treating all
    // symbols as delisted. Once a non-empty authoritative Spot universe is available,
    // stale-symbol pruning is safe.
    if(activeSymbols.size>0){
      const stateMaps=[
        this.fastState,this.lastAlertAt,this.lastAlertScore,this.lastBand,
        this.lastActivityShockAt,this.lastActivityShockKeyBySymbol,this.lastEarlyFlowWatchAt,this.lastEarlyFlowWatchKeyBySymbol,
        this.lastQuietBaseWatchAt,this.lastQuietBaseWatchKeyBySymbol,this.fastShockPendingUntil,
        this.lastMicroScanCycleBySymbol,this.lastDeepScanCycleBySymbol,
        this.lastDeepAtBySymbol,this.firstEligibleAtBySymbol,
        this.marketWideCacheArchiveHydrationAttemptAtBySymbol
      ];
      for(const map of stateMaps)removedInactiveEntries+=pruneInactiveSymbolStateMap(map,activeSymbols);
      const schedulerMaps=[this.scheduler?.lastStartedAt,this.scheduler?.queuedAt,this.scheduler?.lastDeferredAt];
      for(const map of schedulerMaps)removedInactiveEntries+=pruneInactiveSymbolStateMap(map,activeSymbols,{stageQualifiedKeys:true});
    }
    for(const [symbol,until] of this.fastShockPendingUntil){
      if(Number(until)<=Number(now)){this.fastShockPendingUntil.delete(symbol);}
    }
    const beforeShockTimestamps=this.activityShockTimestamps.length;
    this.activityShockTimestamps=this.activityShockTimestamps.filter(at=>Number(at)>Number(now)-60*60*1000);
    const maxShockHistory=Math.max(1,Math.trunc(Number(this.config.maxActivityShockAlertsPerHour)||6));
    if(this.activityShockTimestamps.length>maxShockHistory)this.activityShockTimestamps=this.activityShockTimestamps.slice(-maxShockHistory);
    const shockTimestampsRemoved=beforeShockTimestamps-this.activityShockTimestamps.length;
    if(activeSymbols.size>0){
      for(const symbol of this.marketWideCacheArchiveLastEligibleSymbols){
        if(!activeSymbols.has(symbol))this.marketWideCacheArchiveLastEligibleSymbols.delete(symbol);
      }
    }
    // Scheduler writes are normally flushed after each tick. If durable storage is
    // unavailable for a prolonged period, preserve the newest 5,000 audit events
    // rather than letting a failed-write retry buffer grow without bound.
    const schedulerBuffer=this.scheduler?.buffer;
    let schedulerBufferDropped=0;
    if(Array.isArray(schedulerBuffer)&&schedulerBuffer.length>5000){
      schedulerBufferDropped=schedulerBuffer.length-5000;
      schedulerBuffer.splice(0,schedulerBufferDropped);
      this.schedulerBufferEventsDroppedTotal+=schedulerBufferDropped;
    }
    const candleCacheCleanup=this.pruneCandleWindowCaches(now);
    const lowMomentumCacheTrim=this.trimLowMomentumCandleWindows(now);
    return {
      active_symbols:activeSymbols.size,
      removed_inactive_symbol_entries:removedInactiveEntries,
      expired_shock_timestamps_removed:shockTimestampsRemoved,
      scheduler_buffer_entries:schedulerBuffer?.length??0,
      scheduler_buffer_dropped_this_cycle:schedulerBufferDropped,
      scheduler_buffer_dropped_total:this.schedulerBufferEventsDroppedTotal,
      map_entries:{
        fast_state:this.fastState.size,last_alert_at:this.lastAlertAt.size,last_alert_score:this.lastAlertScore.size,
        last_band:this.lastBand.size,last_activity_shock_at:this.lastActivityShockAt.size,
        fast_shock_pending:this.fastShockPendingUntil.size,last_micro_cycle:this.lastMicroScanCycleBySymbol.size,
        last_deep_cycle:this.lastDeepScanCycleBySymbol.size,last_deep_at:this.lastDeepAtBySymbol.size,
        first_eligible_at:this.firstEligibleAtBySymbol.size,scheduler_started:this.scheduler?.lastStartedAt?.size??0,
        scheduler_queued:this.scheduler?.queuedAt?.size??0,scheduler_deferred:this.scheduler?.lastDeferredAt?.size??0,
        local_5m_candles:this.microFiveMinuteWindowCache.size,deep_candle_windows:this.deepCandleWindowCache.size
      },
      candle_cache_cleanup:candleCacheCleanup,
      low_momentum_cache_trim:lowMomentumCacheTrim
    };
  }
  async rehydrateMarketWideCacheFromArchive(eligible,now=this.clock()){
    if(!this.marketWideKlineCache||typeof this.store.readScanJourneyCandleHistory!=='function')return null;
    // The eligible universe can change while the process is running. Hydrate only
    // symbols whose cache is not ready, and retry missing/stale archive snapshots
    // on a bounded per-symbol cooldown instead of permanently giving up after the
    // first startup pass. This remains archive-only: no REST calls are introduced.
    const eligibleSymbols=[...new Set((Array.isArray(eligible)?eligible:[])
      .map(row=>String(row?.symbol||'').trim().toUpperCase())
      .filter(symbol=>/^[A-Z0-9]{2,25}USDT$/.test(symbol)))];
    const newlyEligible=new Set(eligibleSymbols.filter(symbol=>!this.marketWideCacheArchiveLastEligibleSymbols.has(symbol)));
    this.marketWideCacheArchiveLastEligibleSymbols=new Set(eligibleSymbols);
    let coverage=null;
    try{coverage=this.marketWideKlineCache.coverageReport?.()||null;}catch{}
    const readyBySymbol=new Map((Array.isArray(coverage?.symbols)?coverage.symbols:[])
      .map(item=>[String(item?.symbol||'').trim().toUpperCase(),item?.ready===true]));
    const retryMs=Math.max(60_000,Math.trunc(Number(this.config.marketWideCacheArchiveHydrationRetryMs)||5*60_000));
    const symbols=eligibleSymbols.filter(symbol=>{
      if(readyBySymbol.get(symbol)===true)return false;
      const lastAttempt=this.marketWideCacheArchiveHydrationAttemptAtBySymbol.get(symbol);
      // setSymbols removes cache data for symbols that leave eligibility. If one
      // re-enters, retry immediately even if its previous archive attempt is on cooldown.
      return newlyEligible.has(symbol)||!Number.isFinite(lastAttempt)||Number(now)-lastAttempt>=retryMs;
    });
    if(!symbols.length)return this.marketWideCacheArchiveHydration;
    this.marketWideCacheArchiveHydrationAttempted=true;
    for(const symbol of symbols)this.marketWideCacheArchiveHydrationAttemptAtBySymbol.set(symbol,Number(now));
    const startedAt=this.clock();
    try{
      const minimum=Math.max(60,Math.trunc(Number(this.config.marketWideLightScanMinClosedCandles)||60));
      const maximum=Math.max(minimum,Math.min(96,Math.trunc(Number(this.config.marketWideLightScanMaxClosedCandles)||96)));
      const report=await this.store.readScanJourneyCandleHistory({
        symbols,
        timeframe:'5m',minCandles:minimum,maxCandles:maximum,maxCycles:50,
        maxAgeMs:Math.max(5*60_000,Number(this.config.marketWideLightScanMaxCandleAgeMs)||8*60_000),now
      });
      let seededSymbols=0,seededCandles=0;
      for(const [symbol,candles] of Object.entries(report.series||{})){
        const accepted=this.marketWideKlineCache.seed(symbol,candles,'BINANCE_PUBLIC_REST_CACHE');
        if(accepted>0)seededSymbols++;
        seededCandles+=accepted;
      }
      const cache=this.marketWideKlineCache.health?.()||{};
      this.marketWideCacheArchiveHydration={
        status:'COMPLETE',requested_symbols:report.requested_symbols,
        archive_hydrated_symbols:report.hydrated_symbols,seeded_symbols:seededSymbols,
        seeded_candles:seededCandles,stale_symbols:report.stale_symbols,
        invalid_symbols:report.invalid_symbols,missing_snapshot_symbols:report.missing_snapshot_symbols,
        unreadable_cycles:report.unreadable_cycles,invalid_cycles:report.invalid_cycles,
        cycles_examined:report.cycles_examined,duration_ms:Math.max(0,this.clock()-startedAt),
        cache_ready_symbols:cache.ready_symbols??0,cache_expected_symbols:cache.expected_symbols??0,
        extra_binance_rest_calls:0,archive_mutated:false
      };
      this.logger.info?.('[RADARX_MARKET_WIDE_CACHE_ARCHIVE_REHYDRATE] '+JSON.stringify(this.marketWideCacheArchiveHydration));
      return this.marketWideCacheArchiveHydration;
    }catch(error){
      this.marketWideCacheArchiveHydration={status:'FAILED',reason:String(error?.message??error),
        duration_ms:Math.max(0,this.clock()-startedAt),extra_binance_rest_calls:0,archive_mutated:false};
      this.noteError(error,'market-wide-cache-archive-rehydrate');
      this.logger.warn?.('[RADARX_MARKET_WIDE_CACHE_ARCHIVE_REHYDRATE] '+JSON.stringify(this.marketWideCacheArchiveHydration));
      return this.marketWideCacheArchiveHydration;
    }
  }
  async tick({quote=this.config.quote}={}){
    if(!this.running||this.busy)return false;
    const cycleGeneration=++this.scanGeneration;
    this.busy=true;const scanStartedAt=this.clock();this.busySinceAtMs=scanStartedAt;
    const scanWallStartedAt=Date.now();
    const scanTimeoutMs=Math.max(100,Math.trunc(Number(this.config.scanTimeoutMs)||90000));
    const scanDeadlineAtMs=scanWallStartedAt+scanTimeoutMs;
    const cycleAbortController=new AbortController();
    const previousRestDeadlineAtMs=this.rest.requestDeadlineAtMs;
    const previousRestAbortSignal=this.rest.requestAbortSignal;
    // Every REST request issued by this cycle observes the same wall-clock
    // deadline and cancellation signal. An outer Promise.race alone is not
    // enough: it would release busy=true while leaving the underlying shared
    // Binance fetch pinned for every other radar.
    this.rest.requestDeadlineAtMs=scanDeadlineAtMs;
    this.rest.requestAbortSignal=cycleAbortController.signal;
    let cycleTimedOut=false;
    const cycleError=(code,stage)=>{
      const elapsedMs=Math.max(0,Date.now()-scanWallStartedAt);
      const error=new Error(code+':stage='+stage+':elapsed_ms='+elapsedMs+':limit_ms='+scanTimeoutMs);
      error.code=code;
      return error;
    };
    let cancelCycle;
    const cancelled=new Promise((_,reject)=>{
      cancelCycle=()=>{
        if(!cycleAbortController.signal.aborted)cycleAbortController.abort();
        reject(cycleError('RADAR8_SCAN_CANCELLED','STOP_OR_RESTART'));
      };
    });
    void cancelled.catch(()=>{});
    this.activeCycleCancel=cancelCycle;
    const assertCycleActive=stage=>{
      if(cycleGeneration!==this.scanGeneration||!this.running){
        if(!cycleAbortController.signal.aborted)cycleAbortController.abort();
        throw cycleError('RADAR8_SCAN_CANCELLED',stage);
      }
      if(Date.now()>=scanDeadlineAtMs){
        cycleTimedOut=true;
        if(!cycleAbortController.signal.aborted)cycleAbortController.abort();
        throw cycleError('RADAR8_SCAN_DEADLINE_EXCEEDED',stage);
      }
    };
    const awaitCycleStep=(pending,stage)=>{
      assertCycleActive(stage);
      let timer=null;
      const deadline=new Promise((_,reject)=>{
        timer=setTimeout(()=>{
          cycleTimedOut=true;
          if(!cycleAbortController.signal.aborted)cycleAbortController.abort();
          reject(cycleError('RADAR8_SCAN_DEADLINE_EXCEEDED',stage));
        },Math.max(1,scanDeadlineAtMs-Date.now()));
      });
      return Promise.race([Promise.resolve(pending),deadline,cancelled])
        .then(value=>{assertCycleActive(stage);return value;})
        .finally(()=>{if(timer!==null)clearTimeout(timer);});
    };
    const noteOptionalCycleError=(error,stage)=>{
      if(error?.code==='RADAR8_SCAN_CANCELLED'||error?.code==='RADAR8_SCAN_DEADLINE_EXCEEDED'||
         cycleTimedOut||Date.now()>=scanDeadlineAtMs||cycleGeneration!==this.scanGeneration||!this.running)throw error;
      this.noteError(error,stage);
    };
    const deepCacheHitStart=this.deepCandleCacheHitTotal,deepCacheMissStart=this.deepCandleCacheMissTotal;
    const journeyEntries=new Map(),journeyMicroBySymbol=new Map(),journeyDeepBySymbol=new Map(),journeyDeepCandlesBySymbol=new Map();
    const journey={cycle_id:null,cycle_number:null,quote:INCOMPLETE,source:INCOMPLETE,expected_symbols:[],received_symbols:[],eligible_symbols:[],status:'RUNNING'};
    const makeJourneyEntry=(symbol)=>({
      symbol:String(symbol).toUpperCase(),eligible:false,eligibility_at:INCOMPLETE,first_eligible_at:INCOMPLETE,fast_scan_at:INCOMPLETE,
      ticker:INCOMPLETE,fast:INCOMPLETE,micro_selected_at:INCOMPLETE,micro_selection_lane:INCOMPLETE,
      micro_scan_started_at:INCOMPLETE,micro_scan_completed_at:INCOMPLETE,micro_fingerprint:INCOMPLETE,
      deep_selected_at:INCOMPLETE,deep_selection_lane:INCOMPLETE,deep_scan_started_at:INCOMPLETE,
      deep_scan_completed_at:INCOMPLETE,deep_scan_status:INCOMPLETE,deep_analysis:INCOMPLETE,
      candles_used:{'1m':INCOMPLETE,'5m':INCOMPLETE,'15m':INCOMPLETE,'1h':INCOMPLETE,'4h':INCOMPLETE},
      radar_scores:{RADAR_1:INCOMPLETE,RADAR_2:INCOMPLETE,RADAR_3:INCOMPLETE,RADAR_4:INCOMPLETE,RADAR_5:INCOMPLETE,RADAR_6:INCOMPLETE,RADAR_7:INCOMPLETE,RADAR_8:INCOMPLETE,RADAR_9:INCOMPLETE},
      analyst_scores:INCOMPLETE,analyst_scores_reason:'MULTI_ANALYST_NOT_RUN_FOR_EVERY_RADAR8_SYMBOL',
      decision:INCOMPLETE,rejection_reason:'TICKER_NOT_PROCESSED',
      notification_gate_evaluated_at:INCOMPLETE,notification_gate:INCOMPLETE,notification_gate_rejection_reason:INCOMPLETE,
      notification_attempted_at:INCOMPLETE,notification_request_resolved_at:INCOMPLETE,
      notification_sent_at:INCOMPLETE,notification_status:INCOMPLETE,
      outcomes:incompleteHorizons('NO_SIGNAL_OUTCOME_FOR_THIS_CYCLE')
    });
    const phaseTimings={cache_cleanup_ms:0,universe_refresh_ms:0,ticker_fast_selection_ms:0,market_wide_light_scan_ms:0,market_context_ms:0,
      outcome_maintenance_ms:0,micro_scan_ms:0,market_micro_overlap_ms:0,
      deep_scan_ms:0,signal_archive_ms:0,notification_ms:0};
    let cacheCleanupSummary={deep_removed:0,micro_5m_removed:0,deep_entries:this.deepCandleWindowCache.size,micro_5m_entries:this.microFiveMinuteWindowCache.size};
    try{
      const cacheCleanupStartedAt=this.clock();
      cacheCleanupSummary=this.pruneCandleWindowCaches(cacheCleanupStartedAt);
      phaseTimings.cache_cleanup_ms=Math.max(0,this.clock()-cacheCleanupStartedAt);
      // Hydration must be protected by the same lifecycle guard as the scan.
      await awaitCycleStep(this.scheduler.hydrate(),'SCHEDULER_HYDRATE');
      const q=this.normalizeQuote(quote);
      await awaitCycleStep(this.hydrateScanJourneyState(),'JOURNEY_STATE_HYDRATE');
      const now=this.clock();
      journey.quote=q;journey.cycle_id=makeScanJourneyCycleId(q,scanStartedAt);
      const universeRefreshStartedAt=this.clock();
      if(now-this.universeAt>this.config.universeRefreshMs||!this.universe.length)await awaitCycleStep(this.refreshUniverse(q),'UNIVERSE_REFRESH');
      phaseTimings.universe_refresh_ms=Math.max(0,this.clock()-universeRefreshStartedAt);
      journey.expected_symbols=[...this.universe];
      for(const symbol of journey.expected_symbols)if(!journeyEntries.has(symbol))journeyEntries.set(symbol,makeJourneyEntry(symbol));
      const tickerFastStartedAt=this.clock();
      const {rows:rawRows,source:tickerSource}=await awaitCycleStep(this.tickerRows(q),'TICKER_ROWS');
      const expected=[...this.universe],set=new Set(expected);
      const receivedSymbols=[...new Set(rawRows.map(x=>x.symbol).filter(x=>set.has(x)))];
      const rawBySymbol=new Map(rawRows.filter(x=>set.has(x.symbol)).map(x=>[x.symbol,x]));
      // Track bounded ticker-delta history across the whole received Spot USDT
      // universe so an early burst below the normal liquidity floor is visible.
      const fastBySymbol=new Map();
      for(const row of rawBySymbol.values())fastBySymbol.set(row.symbol,this.updateFastState(row));
      const eligible=rawRows.filter(x=>set.has(x.symbol)&&x.quoteVolume24h>=this.config.minQuoteVolume24h);
      const eligibleBySymbol=new Map(eligible.map(x=>[x.symbol,x]));
      const fastScanAt=this.clock(),eligibleSet=new Set(eligible.map(x=>x.symbol));
      this.firstEligibleAtBySymbol=reconcileEligibilityQueueAge({
        previous:this.firstEligibleAtBySymbol,universeSymbols:expected,
        tickerBySymbol:rawBySymbol,eligibleSymbols:eligible.map(x=>x.symbol),
        minQuoteVolume24h:this.config.minQuoteVolume24h,now:fastScanAt
      });
      journey.expected_symbols=expected;journey.received_symbols=receivedSymbols;journey.eligible_symbols=eligible.map(x=>x.symbol);
      journey.raw_ticker_source=tickerSource;journey.eligible_at=fastScanAt;
      for(const symbol of expected){
        const entry=journeyEntries.get(symbol)||makeJourneyEntry(symbol),ticker=rawBySymbol.get(symbol),isEligible=eligibleBySymbol.has(symbol);
        entry.eligible=isEligible;
        entry.ticker=ticker?{
          price:Number.isFinite(Number(ticker.lastPrice))?Number(ticker.lastPrice):INCOMPLETE,
          price_change_24h:Number.isFinite(Number(ticker.priceChange24h))?Number(ticker.priceChange24h):INCOMPLETE,
          quote_volume_24h:Number.isFinite(Number(ticker.quoteVolume24h))?Number(ticker.quoteVolume24h):INCOMPLETE,
          trade_count_24h:Number.isFinite(Number(ticker.tradeCount24h))?Number(ticker.tradeCount24h):INCOMPLETE,
          high_24h:Number.isFinite(Number(ticker.highPrice24h))?Number(ticker.highPrice24h):INCOMPLETE,
          low_24h:Number.isFinite(Number(ticker.lowPrice24h))?Number(ticker.lowPrice24h):INCOMPLETE,
          source:tickerSource||INCOMPLETE,as_of:fastScanAt
        }:INCOMPLETE;
        if(isEligible){
          entry.eligibility_at=fastScanAt;entry.first_eligible_at=this.firstEligibleAtBySymbol.get(symbol)||fastScanAt;entry.fast_scan_at=fastScanAt;
          entry.fast=normalizeMissing(fastBySymbol.get(symbol)||INCOMPLETE);
          entry.rejection_reason=INCOMPLETE;
          const fs=fastCandidateScore(ticker,entry.fast,this.config);
          ensureRadar8ScoreContainer(entry,fs);
        } else {
          entry.rejection_reason=!ticker?'TICKER_MISSING_FROM_RECEIVED_UNIVERSE':
            !Number.isFinite(Number(ticker.quoteVolume24h))?'QUOTE_VOLUME_MISSING':
            Number(ticker.quoteVolume24h)<Number(this.config.minQuoteVolume24h)?'BELOW_MIN_QUOTE_VOLUME_24H':'NOT_ELIGIBLE_FOR_SPOT_USDT_SCAN';
        }
        journeyEntries.set(symbol,entry);
      }
      this.fastScannedTotal=eligible.length;
      const fastSeenAt=fastScanAt;
      const underfloorBurstCandidates=this.config.lowLiquidityBurstBypassEnabled===false?[]:
        selectUnderfloorFastShockCandidates({
          rows:[...rawBySymbol.values()],fastBySymbol,pendingUntilBySymbol:this.fastShockPendingUntil,
          now:fastSeenAt,minQuoteVolume24h:this.config.minQuoteVolume24h,
          minQuoteVolumeRatio:this.config.lowLiquidityBurstMinQuoteVolumeRatio??0.000001,
          limit:this.config.lowLiquidityBurstBypassMaxCandidates??4,config:this.config,
          lastMicroScannedAt:symbol=>this.scheduler.lastScanAt('MICRO',symbol)
        });
      for(const row of eligible)this.scheduler.ensureQueued('MICRO',row.symbol,fastSeenAt);
      for(const row of underfloorBurstCandidates)this.scheduler.ensureQueued('MICRO',row.symbol,fastSeenAt);
      const cycle=this.scans+1;
      let marketWideLightResult=null,marketWideLightApplied=false;
      let marketWidePoolGateReason='NOT_EVALUATED';
      let marketWidePoolCandidateRows=0;
      let marketWidePoolRequiredRows=Math.min(12,eligible.length);
      let microSelectionInput=eligible;
      const marketWideLightStartedAt=this.clock();
      let bookTickerBySymbol=new Map();
      if(this.config.marketWideLightScanEnabled!==false&&this.marketWideKlineCache){
        bookTickerBySymbol=await awaitCycleStep(this.refreshMarketWideBookTickerSnapshot(),'BOOK_TICKER_SNAPSHOT');
        try{
          this.marketWideKlineCache.setSymbols(eligible.map(row=>row.symbol));
          if(!this.marketWideKlineCache.running)this.marketWideKlineCache.start();
          // Archive hydration can inspect and decompress up to 50 historical journey files.
          // Keep this lower-priority cache recovery off the live scan's critical path and
          // coalesce attempts so only one archive read is active at a time. The bounded
          // Binance REST warm-up below remains responsible for missing fresh cache windows.
          if(!this.marketWideCacheArchiveHydrationTask){
            const task=Promise.resolve()
              .then(()=>this.rehydrateMarketWideCacheFromArchive(eligible,fastSeenAt))
              .catch(error=>{this.noteError(error,'market-wide-cache-archive-rehydrate');return null;})
              .finally(()=>{if(this.marketWideCacheArchiveHydrationTask===task)this.marketWideCacheArchiveHydrationTask=null;});
            this.marketWideCacheArchiveHydrationTask=task;
          }
          // Cache missing/stale 5m windows in the background using the shared, bounded
          // REST budget. Keep the current scan non-blocking while the remaining symbols warm.
          if(this.config.marketWideCacheWarmupEnabled!==false&&
              typeof this.marketWideKlineCache.warmupMissing==='function'){
            this.marketWideKlineCache.warmupMissing({concurrency:3,limit:96,retryMs:90_000})
              .catch(error=>this.noteError(error,'market-wide-candle-warmup'));
          }
        }catch(error){this.noteError(error,'market-wide-light-stream');}
      }
      if(this.config.marketWideLightScanEnabled!==false){
        try{
          // Book-ticker REST is fetched after the fast ticker snapshot. Use the
          // actual evaluation timestamp so a fresh book is not rejected as future data.
          const lightScanAt=this.clock();
          marketWideLightResult=this.marketWideLightScan.scan({
            eligible,getSeries:symbol=>this.marketWideKlineCache?.getSeries(symbol,96)||null,
            benchmarkTicker:rawBySymbol.get('BTCUSDT')||null,
            getBookTicker:symbol=>bookTickerBySymbol.get(String(symbol||'').toUpperCase())||null,
            now:lightScanAt,cycle,
            isExceptional:row=>{
              const fast=fastBySymbol.get(row.symbol)||{};
              return isExceptionalMicroCandidate(row,fast,this.config)||isFastActivityShockCandidate(row,fast,this.config)||
                isFastEarlyWatchCandidate(row,fast,this.config)||
                Number(this.fastShockPendingUntil.get(String(row.symbol).toUpperCase())||0)>fastSeenAt;
            },
            lastMicroScannedAt:symbol=>this.scheduler.lastScanAt('MICRO',symbol),
            lastDeepScannedAt:symbol=>Number(this.lastDeepAtBySymbol.get(String(symbol||'').toUpperCase())||0)||null
          });
          const lightPoolSet=new Set(marketWideLightResult.candidateSymbols);
          let cacheProof=null;
          try{cacheProof=this.marketWideKlineCache?.health?.()||null;}catch{}
          const fullMarketCacheReady=cacheProof?.full_market_coverage_ready===true;
          const marketWideCachePoolReady=isMarketWideCachePoolReady(
            cacheProof,this.config.marketWideLightScanMinCoverageRatio);
          const marketWideCacheFallbackReady=isMarketWideCacheFallbackPoolReady(
            cacheProof,marketWideLightResult.coverageReady,this.config.marketWideLightScanMinCoverageRatio);
          const marketWideCacheSelectionReady=marketWideCachePoolReady||marketWideCacheFallbackReady;
          const expectedCacheSymbols=Number(cacheProof?.expected_symbols)||0;
          const readyCacheSymbols=Number(cacheProof?.ready_symbols)||0;
          const marketWideCacheReadyRatio=expectedCacheSymbols>0?readyCacheSymbols/expectedCacheSymbols:0;
          marketWidePoolRequiredRows=Math.min(12,eligible.length);
          if(this.config.marketWideLightScanEnabled===false){
            marketWidePoolGateReason='LIGHT_SCAN_DISABLED';
          }else if(this.config.marketWideLightScanPoolActivationEnabled===false){
            marketWidePoolGateReason='POOL_ACTIVATION_DISABLED';
          }else if(!marketWideLightResult.coverageReady){
            marketWidePoolGateReason='LIGHT_SCAN_COVERAGE_NOT_READY';
          }else if(!marketWideCacheSelectionReady){
            if(!marketWideLightResult.coverageReady)marketWidePoolGateReason='LIGHT_SCAN_COVERAGE_NOT_READY';
            else if(marketWideCacheReadyRatio<Math.max(0.10,Number(this.config.marketWideLightScanMinCoverageRatio)||0.10))
              marketWidePoolGateReason='CACHE_READY_RATIO_BELOW_MINIMUM';
            else if(cacheProof?.websocket_subscription_complete!==true)
              marketWidePoolGateReason='WS_SUBSCRIPTION_INCOMPLETE_AND_NO_FRESH_CACHE_FALLBACK';
            else if(cacheProof?.websocket_sync_ready!==true)
              marketWidePoolGateReason='WS_SYNC_NOT_READY_AND_NO_FRESH_CACHE_FALLBACK';
            else marketWidePoolGateReason='CACHE_POOL_GATE_NOT_READY';
          }else if(!this.marketWideKlineCache){
            marketWidePoolGateReason='KLINE_CACHE_UNAVAILABLE';
          }else if(eligible.length<Math.min(12,Number(this.config.microScanCandidates)||12)){
            marketWidePoolGateReason='ELIGIBLE_UNIVERSE_BELOW_MINIMUM';
          }else{
            const pool=marketWideLightResult.candidateRows.filter(row=>lightPoolSet.has(selectionSymbol(row)));
            marketWidePoolCandidateRows=pool.length;
            if(pool.length>=marketWidePoolRequiredRows){
              microSelectionInput=pool;marketWideLightApplied=true;
              marketWidePoolGateReason=marketWideCachePoolReady?'APPLIED':'APPLIED_FRESH_CLOSED_CACHE_FALLBACK';
            }else marketWidePoolGateReason='CANDIDATE_POOL_TOO_SMALL';
          }
          marketWideLightResult.summary.micro_pool_applied=marketWideLightApplied;
          marketWideLightResult.summary.market_wide_pool_gate_reason=marketWidePoolGateReason;
          marketWideLightResult.summary.market_wide_pool_candidate_rows=marketWidePoolCandidateRows;
          marketWideLightResult.summary.market_wide_pool_required_rows=marketWidePoolRequiredRows;
          marketWideLightResult.summary.market_wide_ws_live_at_selection=cacheProof?.websocket_live===true;
          marketWideLightResult.summary.market_wide_ws_subscription_complete_at_selection=cacheProof?.websocket_subscription_complete===true;
          marketWideLightResult.summary.market_wide_ws_sync_ready_at_selection=cacheProof?.websocket_sync_ready===true;
          marketWideLightResult.summary.market_wide_cache_ready_symbols_at_selection=readyCacheSymbols;
          marketWideLightResult.summary.market_wide_cache_expected_symbols_at_selection=expectedCacheSymbols;
          marketWideLightResult.summary.book_ticker_snapshot_symbol_count=bookTickerBySymbol.size;
          marketWideLightResult.summary.book_ticker_snapshot_status=this.marketWideBookTickerStats?.status??'NOT_RECORDED';
          marketWideLightResult.summary.book_ticker_snapshot_response_rows=Number(this.marketWideBookTickerStats?.response_rows)||0;
          marketWideLightResult.summary.book_ticker_snapshot_valid_rows=Number(this.marketWideBookTickerStats?.valid_rows)||0;
          marketWideLightResult.summary.book_ticker_snapshot_age_ms=this.marketWideBookTickerAt>0
            ?Math.max(0,fastSeenAt-this.marketWideBookTickerAt):null;
          marketWideLightResult.summary.market_wide_cache_coverage_ready=marketWideCachePoolReady;
          marketWideLightResult.summary.market_wide_cache_fallback_pool_ready=marketWideCacheFallbackReady;
          marketWideLightResult.summary.market_wide_cache_selection_ready=marketWideCacheSelectionReady;
          marketWideLightResult.summary.market_wide_cache_ready_ratio=marketWideCacheReadyRatio;
          marketWideLightResult.summary.full_market_cache_coverage_ready=fullMarketCacheReady;
          marketWideLightResult.summary.websocket_advanced_symbols=Number(cacheProof?.websocket_advanced_symbols)||0;
          marketWideLightResult.summary.legacy_micro_selector_active=!marketWideLightApplied;
          marketWideLightResult.summary.micro_capacity_configured=Number(this.config.microScanCandidates)||12;
          marketWideLightResult.summary.micro_input_total=microSelectionInput.length;
          marketWideLightResult.summary.scan_duration_ms=Math.max(0,this.clock()-marketWideLightStartedAt);
          for(const row of eligible){
            const entry=journeyEntries.get(row.symbol),light=marketWideLightResult.audit.get(row.symbol);
            if(entry&&light)entry.market_wide_light_scan=normalizeMissing({...light});
            const eventBreakout=light?.event_driven_breakout;
            if(eventBreakout?.needs_micro_confirmation===true){
              const fast=fastBySymbol.get(row.symbol)||{};
              fastBySymbol.set(row.symbol,{...fast,market_wide_event_driven_breakout:eventBreakout});
            }
          }
        }catch(error){
          this.noteError(error,'market-wide-light-scan');
          marketWidePoolGateReason='LIGHT_SCAN_ERROR';
          marketWideLightResult=null;microSelectionInput=eligible;marketWideLightApplied=false;
        }
      }
      phaseTimings.market_wide_light_scan_ms=Math.max(0,this.clock()-marketWideLightStartedAt);
      if(marketWideLightResult)marketWideLightResult.summary.scan_duration_ms=phaseTimings.market_wide_light_scan_ms;
      // These candidates bypass only the market-wide light pool so a strong,
      // confirmed ticker shock below the daily volume floor gets Micro evidence.
      // They remain ineligible for alerts unless they later pass normal gates.
      if(underfloorBurstCandidates.length){
        const combined=[...microSelectionInput,...underfloorBurstCandidates],seen=new Set();
        microSelectionInput=combined.filter(row=>{
          const symbol=selectionSymbol(row);
          if(!symbol||seen.has(symbol))return false;
          seen.add(symbol);return true;
        });
      }
      const selected=this.selectMicro(microSelectionInput,fastBySymbol,cycle);
      const lightCandidateSymbols=new Set(marketWideLightResult?.candidateSymbols||[]);
      const lightEligibleCandidateSet=new Set(marketWideLightResult?.selected?.map(item=>item.symbol)||[]);
      for(const row of eligible)this.scheduler.record({stage:'FAST',symbol:row.symbol,eventType:'COMPLETED',cycle,at:fastSeenAt,
        queuedAt:tickerFastStartedAt,startedAt:tickerFastStartedAt,elapsedMs:Math.max(0,fastSeenAt-tickerFastStartedAt),fastSeenAt,
        reasonCode:'ALL_ELIGIBLE_TICKER_FAST_SCAN',
        extra:{last_price:row.lastPrice,quote_volume_24h:row.quoteVolume24h,trade_count_24h:row.tradeCount24h}});
      this.scheduler.record({stage:'FAST',eventType:'CYCLE_COMPLETE',cycle,at:fastSeenAt,
        elapsedMs:Math.max(0,fastSeenAt-tickerFastStartedAt),reasonCode:'ALL_ELIGIBLE_TICKERS_OBSERVED',
        extra:{symbols_total:eligible.length,expected_total:expected.length,received_total:receivedSymbols.length}});
      const selectedMicroSchedulerSymbols=new Set(selected.map(selectionSymbol));
      for(const row of eligible)if(!selectedMicroSchedulerSymbols.has(selectionSymbol(row)))
        this.scheduler.defer('MICRO',row.symbol,{cycle,at:fastSeenAt,fastSeenAt,
          reasonCode:marketWideLightApplied&&!lightCandidateSymbols.has(selectionSymbol(row))?'MARKET_WIDE_LIGHT_SCAN_DEFERRED':'MICRO_BATCH_CAPACITY'});
      for(const row of selected){
        const lane=row._selection_lane||'score';
        this.scheduler.selected('MICRO',row.symbol,{cycle,at:fastSeenAt,lane,reasonCode:schedulerLaneReason(lane,'MICRO'),fastSeenAt});
      }
      journey.cycle_number=cycle;
      const selectedMicroSet=new Set(selected.map(x=>x.symbol));
      for(const row of eligible){
        const entry=journeyEntries.get(row.symbol);
        if(!selectedMicroSet.has(row.symbol))entry.rejection_reason=marketWideLightApplied&&!lightCandidateSymbols.has(selectionSymbol(row))?
          'MARKET_WIDE_LIGHT_SCAN_DEFERRED':'NOT_SELECTED_MICRO_CAPACITY_THIS_CYCLE';
      }
      for(const row of selected){
        const entry=journeyEntries.get(row.symbol);
        if(entry){
          entry.micro_selected_at=this.clock();entry.micro_selection_lane=row._selection_lane||INCOMPLETE;entry.rejection_reason=INCOMPLETE;
          ensureRadar8ScoreContainer(entry,fastCandidateScore(row,fastBySymbol.get(row.symbol)||{},this.config));
          if(row._low_liquidity_burst_bypass===true){
            entry.low_liquidity_burst_bypass=true;
            entry.low_liquidity_burst_policy='MICRO_ONLY_NORMAL_ENTRY_GATES_REQUIRED';
          }
        }
      }
      phaseTimings.ticker_fast_selection_ms=Math.max(0,this.clock()-tickerFastStartedAt);
      let btcFive=[],marketContext={},btcFiveMinuteCacheHit=false,btcFiveMinuteContextCacheHit=false,btcOneHourContextCacheHit=false;
      const marketContextStartedAt=this.clock();
      let marketContextCompletedAt=marketContextStartedAt;
      const marketContextPromise=(async()=>{
        try{
          const result=await awaitCycleStep(fetchRadar8MarketContext({
            rest:this.rest,marketWideKlineCache:this.marketWideKlineCache,
            cachedFiveMinuteContext:this.cachedBtcFiveMinuteContext,
            cachedOneHourContext:this.cachedBtcOneHourContext,config:this.config,
            eligible,now:this.clock()
          }),'MARKET_CONTEXT');
          btcFive=result.btcFive;
          marketContext=result.marketContext;
          this.cachedBtcFiveMinuteContext=result.fiveMinuteContextCache;
          this.cachedBtcOneHourContext=result.oneHourContextCache;
          btcFiveMinuteCacheHit=result.fiveMinuteCacheHit;
          btcFiveMinuteContextCacheHit=result.fiveMinuteContextCacheHit;
          btcOneHourContextCacheHit=result.oneHourCacheHit;
        }catch(e){noteOptionalCycleError(e,'market-context');}
        finally{marketContextCompletedAt=this.clock();}
        return {btcFive,marketContext};
      })();
      let outcomeMaintenanceWorkMs=0;
      const historyAlerts=[];
      try{
        const historyReadStartedAt=this.clock();
        if(typeof this.store.readEarlyExpansionAlerts==='function')historyAlerts.push(...await awaitCycleStep(this.store.readEarlyExpansionAlerts({sinceMs:now-45*24*60*60*1000,limit:100}),'EARLY_ALERT_HISTORY'));
        if(typeof this.store.readFalconEyeAlerts==='function')historyAlerts.push(...await awaitCycleStep(this.store.readFalconEyeAlerts({sinceMs:now-45*24*60*60*1000,limit:100}),'FALCON_ALERT_HISTORY'));
        outcomeMaintenanceWorkMs+=Math.max(0,this.clock()-historyReadStartedAt);
      }catch(e){this.noteError(e,'outcome-history-read');}
      const importStartedAt=this.clock();
      await awaitCycleStep(importHistoricalPreExpansionSignals(this.store,historyAlerts,{now,logger:this.logger}).catch(e=>noteOptionalCycleError(e,'outcome-history-import')),'OUTCOME_HISTORY_IMPORT');
      outcomeMaintenanceWorkMs+=Math.max(0,this.clock()-importStartedAt);

      // Candle fetches run concurrently with the independent BTC context fetch.
      // Each micro worker awaits the same context only after its 1m/5m reads finish.
      const microScanStartedAt=this.clock();
      let microScanCompletedAt=microScanStartedAt;
      const btcFivePromise=marketContextPromise.then(result=>result.btcFive);
      const cacheHealthForConcurrency=this.marketWideKlineCache?.health?.()||{};
      const restHealthForConcurrency=this.rest.health?.()||{};
      const numericMetric=value=>value!==null&&value!==undefined&&value!==''&&Number.isFinite(Number(value))?Number(value):null;
      const readyCacheSymbols=numericMetric(cacheHealthForConcurrency.ready_symbols);
      const expectedCacheSymbols=numericMetric(cacheHealthForConcurrency.expected_symbols);
      const {weightRatio:restWeightRatio,requestRatio:restRequestRatio}=radar8RestPressureRatios(restHealthForConcurrency);
      const microConcurrencyInputs={
        market_wide_ready_ratio:readyCacheSymbols!==null&&expectedCacheSymbols>0?readyCacheSymbols/expectedCacheSymbols:null,
        rest_request_ratio:restRequestRatio,
        rest_weight_ratio:restWeightRatio,
        shared_requests_last_minute:numericMetric(restHealthForConcurrency.shared_requests_last_minute),
        shared_max_requests_per_minute:numericMetric(restHealthForConcurrency.shared_max_requests_per_minute),
        shared_estimated_weight_last_minute:numericMetric(restHealthForConcurrency.shared_estimated_weight_last_minute),
        shared_max_weight_per_minute:numericMetric(restHealthForConcurrency.shared_max_weight_per_minute),
        shared_inflight_requests:numericMetric(restHealthForConcurrency.shared_queue_depth),
        shared_cache_entries:numericMetric(restHealthForConcurrency.shared_cache_entries)
      };
      const priorCycleDuration=Number(this.lastCoverage?.scan_duration_ms);
      const microRssBytes=currentRadar8RssBytes();
      const microConcurrency=adaptiveRadar8MicroConcurrency(
        this.config.microConcurrency,cacheHealthForConcurrency,restHealthForConcurrency,selected.length,
        Number.isFinite(priorCycleDuration)?priorCycleDuration:null,microRssBytes
      );
      const microScanPromise=boundedMap(selected,microConcurrency,async row=>{
        const entry=journeyEntries.get(row.symbol),startedAt=this.clock(),lane=row._selection_lane||'score';
        const started=this.scheduler.started('MICRO',row.symbol,{cycle,at:startedAt,lane,
          reasonCode:schedulerLaneReason(lane,'MICRO'),fastSeenAt});
        if(entry)entry.micro_scan_started_at=startedAt;
        try{
          const result=await awaitCycleStep(this.microScan(row,fastBySymbol.get(row.symbol)||{},btcFivePromise),'MICRO_SCAN:'+row.symbol);
          const completed=this.clock();
          if(entry){
            entry.micro_scan_completed_at=completed;
            entry.micro_fingerprint=normalizeMissing(result.micro_fingerprint||INCOMPLETE);
            entry.candles_used['1m']=closedCandleSnapshot(result.oneMinute,completed);
            entry.candles_used['5m']=closedCandleSnapshot(result.fiveMinute,completed);
            ensureRadar8ScoreContainer(entry,fastCandidateScore(row,fastBySymbol.get(row.symbol)||{},this.config)).micro_score=hasFiniteNumber(result.micro_fingerprint?.score)?Number(result.micro_fingerprint.score):INCOMPLETE;
            if(result.failed){entry.rejection_reason=result.error||'MICRO_SCAN_FAILED';entry.decision='DATA_INSUFFICIENT';}
          }
          const fp=result?.micro_fingerprint||{};
          const incomplete=Boolean(result?.failed)||!hasFiniteNumber(fp.score)||
            ['DATA_INSUFFICIENT','WARMING_UP','INCOMPLETE'].includes(String(fp.stage||'').toUpperCase());
          this.scheduler.finished('MICRO',row.symbol,{cycle,at:completed,startedAt,
            outcome:result?.failed?'FAILED':incomplete?'INCOMPLETE':'COMPLETED',lane,
            reasonCode:result?.failed?'MICRO_SCAN_EXCEPTION':incomplete?'MICRO_FINGERPRINT_INCOMPLETE':'MICRO_FINGERPRINT_READY',
            failureCounted:Boolean(result?.failed),fastSeenAt,
            extra:{score_available:hasFiniteNumber(fp.score),fingerprint_stage:fp.stage||null}});
          const scheduledResult={...(result&&typeof result==='object'?result:{}),scheduler_wait_ms:started.wait_ms,
            scheduler_scan_started_at_ms:startedAt,scheduler_scan_completed_at_ms:completed};
          journeyMicroBySymbol.set(row.symbol,scheduledResult);
          return scheduledResult;
        }catch(e){
          const completed=this.clock();
          this.failedTotal++;this.noteError(e,'micro-row');
          this.scheduler.finished('MICRO',row.symbol,{cycle,at:completed,startedAt,outcome:'FAILED',
            lane,reasonCode:'MICRO_SCAN_EXCEPTION',failureCounted:true,fastSeenAt,extra:{error:String(e?.message??e)}});
          if(entry){entry.micro_scan_completed_at=completed;entry.micro_fingerprint=INCOMPLETE;entry.rejection_reason=String(e?.message??e);entry.decision='DATA_INSUFFICIENT';}
          const failed={symbol:row.symbol,failed:true,error:String(e?.message??e),
            scheduler_wait_ms:started.wait_ms,scheduler_scan_started_at_ms:startedAt,scheduler_scan_completed_at_ms:completed,
            micro_fingerprint:{score:null,confirmation_count:0,eligible:false,closed_candles_only:true},source:sourceList([tickerSource])};
          journeyMicroBySymbol.set(row.symbol,failed);
          return failed;
        }
      }).then(result=>{microScanCompletedAt=this.clock();return result;});

      const marketContextResult=await awaitCycleStep(marketContextPromise,'MARKET_CONTEXT_RESULT');
      btcFive=marketContextResult.btcFive;
      marketContext=marketContextResult.marketContext;
      phaseTimings.market_context_ms=Math.max(0,marketContextCompletedAt-marketContextStartedAt);
      const markoutStartedAt=this.clock();
      await awaitCycleStep(updatePreExpansionMarkouts(this.store,rawRows,{now,marketContext,logger:this.logger}).catch(e=>noteOptionalCycleError(e,'outcome-markout')),'OUTCOME_MARKOUT');
      outcomeMaintenanceWorkMs+=Math.max(0,this.clock()-markoutStartedAt);
      const reportStartedAt=this.clock();
      await awaitCycleStep(maybeLogPreExpansionOutcomeReport(this.store,{logger:this.logger,now}).catch(e=>noteOptionalCycleError(e,'outcome-report')),'OUTCOME_REPORT');
      outcomeMaintenanceWorkMs+=Math.max(0,this.clock()-reportStartedAt);

      // Historical closed-candle backfill is lower priority than live detection.
      // Run it asynchronously with a bounded cadence so slow archive catch-up cannot
      // hold a complete-market Radar 8 cycle hostage.
      if(!this.outcomeBackfillTask&&this.clock()>=this.outcomeBackfillNextAttemptAt){
        const backfillStartedAt=this.clock();
        const task=backfillHistoricalPreExpansionOutcomes(this.store,this.rest,{now:backfillStartedAt,logger:this.logger})
          .then(result=>{
            const completedAt=this.clock();
            const advertisedNextAt=Number(result?.next_eligible_at);
            const fallbackDelay=result?.throttled
              ?Math.max(15_000,Number(result?.retry_after_ms)||60_000)
              :60_000;
            this.outcomeBackfillNextAttemptAt=Number.isFinite(advertisedNextAt)&&advertisedNextAt>completedAt
              ?advertisedNextAt:completedAt+fallbackDelay;
            const details={
              started_at:new Date(backfillStartedAt).toISOString(),completed_at:new Date(completedAt).toISOString(),
              duration_ms:Math.max(0,completedAt-backfillStartedAt),evaluated:Number(result?.evaluated||0),
              skipped:Number(result?.skipped||0),selected:Number(result?.selected||0),
              reason:result?.reason||null,throttled:result?.throttled===true,
              next_eligible_at:this.outcomeBackfillNextAttemptAt,
              retry_after_ms:Math.max(0,this.outcomeBackfillNextAttemptAt-completedAt)
            };
            if(result?.throttled===true){
              if(completedAt-this.lastOutcomeBackfillThrottleLogAt>=3*60_000){
                this.logger.info?.('[RADARX_OUTCOME_BACKFILL_SKIPPED] '+JSON.stringify(details));
                this.lastOutcomeBackfillThrottleLogAt=completedAt;
              }
            }else if(result?.reason==='NO_MATURE_UNMEASURED_HORIZONS'){
              this.logger.info?.('[RADARX_OUTCOME_BACKFILL_IDLE] '+JSON.stringify(details));
            }else{
              this.logger.info?.('[RADARX_OUTCOME_BACKFILL_COMPLETE] '+JSON.stringify(details));
            }
            return result;
          })
          .catch(e=>{this.noteError(e,'outcome-history-backfill');this.outcomeBackfillNextAttemptAt=this.clock()+60_000;return null;})
          .finally(()=>{if(this.outcomeBackfillTask===task)this.outcomeBackfillTask=null;});
        this.outcomeBackfillTask=task;
      }
      phaseTimings.outcome_maintenance_ms=outcomeMaintenanceWorkMs;

      const microScanned=await awaitCycleStep(microScanPromise,'MICRO_SCAN_POOL');
      const microFlowWatchCandidates=microScanned.map(item=>buildMicroEarlyFlowWatchCandidate(item,this.clock(),this.config)).filter(Boolean);
      let watchAlertsThisCycle=0;
      const previousEarlyFlowWatchKeys=new Set(historyAlerts.filter(x=>x?.event==='EARLY_FLOW_WATCH_ONLY').map(x=>String(x?.id||'')));
      const previousQuietBaseWatchKeys=new Set(historyAlerts.filter(x=>x?.event==='QUIET_BASE_PRE_EXPANSION_WATCH_ONLY').map(x=>String(x?.id||'')));
      // Persist Micro-confirmed watch-only observations before spending time on the
      // bounded Deep batch. The selector has already enforced closed candle, score,
      // confirmations, participation, positive flow and anti-chase constraints.
      for(const candidate of microFlowWatchCandidates){
        const symbol=String(candidate.symbol||'').toUpperCase();
        const watchAlert=buildEarlyFlowWatchAlert(candidate,now);
        const watchKey=String(watchAlert.id||'');
        const lastAt=Number(this.lastEarlyFlowWatchAt.get(symbol)||0);
        const cooldown=Math.max(0,Number(this.config.earlyFlowWatchCooldownMs??10*60*1000));
        if(previousEarlyFlowWatchKeys.has(watchKey)||this.lastEarlyFlowWatchKeyBySymbol.get(symbol)===watchKey||now-lastAt<cooldown)continue;
        const watchStatus=await awaitCycleStep(this.recordWatchOnlyAlert(watchAlert,'MICRO_EARLY_FLOW_WATCH_TRACE'),'MICRO_WATCH_NOTIFICATION:'+symbol);
        if(!watchStatus.stored&&!watchStatus.pushAttempted)continue;
        this.lastEarlyFlowWatchAt.set(symbol,now);
        this.lastEarlyFlowWatchKeyBySymbol.set(symbol,watchKey);
        previousEarlyFlowWatchKeys.add(watchKey);
        watchAlertsThisCycle++;
        const journeyEntry=journeyEntries.get(symbol);
        if(journeyEntry){
          journeyEntry.notification_status=watchStatus.pushStatus;
          journeyEntry.notification_gate_rejection_reason='WATCH_ONLY_NOT_ENTRY_ELIGIBLE';
          journeyEntry.alert_id=watchKey;
          journeyEntry.alert_stage='WATCH_EARLY';
        }
      }
      phaseTimings.micro_scan_ms=Math.max(0,microScanCompletedAt-microScanStartedAt);
      phaseTimings.market_micro_overlap_ms=Math.max(0,
        Math.min(marketContextCompletedAt,microScanCompletedAt)-Math.max(marketContextStartedAt,microScanStartedAt));
      const priorDeepCycles=new Map(this.lastDeepScanCycleBySymbol);
      const deepPoolBeforeSelection=microScanned.filter(x=>x&&!x.failed&&selectionSymbol(x)&&hasFiniteNumber(x.micro_fingerprint?.score));
      const deepSelectionAt=this.clock();
      for(const item of deepPoolBeforeSelection)this.scheduler.ensureQueued('DEEP',selectionSymbol(item),deepSelectionAt);
      const deepTargets=this.selectDeepFromMicro(microScanned,cycle);
      const selectedDeepSchedulerSymbols=new Set(deepTargets.map(selectionSymbol));
      for(const item of deepPoolBeforeSelection)if(!selectedDeepSchedulerSymbols.has(selectionSymbol(item)))
        this.scheduler.defer('DEEP',selectionSymbol(item),{cycle,at:deepSelectionAt,fastSeenAt,reasonCode:'DEEP_BATCH_CAPACITY',
          extra:{micro_score:item.micro_fingerprint?.score??null}});
      for(const item of deepTargets){
        const lane=item._selection_lane||'score';
        this.scheduler.selected('DEEP',selectionSymbol(item),{cycle,at:deepSelectionAt,lane,
          reasonCode:schedulerLaneReason(lane,'DEEP'),fastSeenAt,extra:{micro_score:item.micro_fingerprint?.score??null}});
      }
      for(const micro of deepTargets){
        const symbol=selectionSymbol(micro),entry=journeyEntries.get(symbol);
        if(entry){entry.deep_selected_at=this.clock();entry.deep_selection_lane=micro._selection_lane||INCOMPLETE;entry.deep_scan_status='RUNNING';entry.rejection_reason=INCOMPLETE;}
      }
      const deepCacheHealthForConcurrency=this.marketWideKlineCache?.health?.()||{};
      const deepRestHealthForConcurrency=this.rest.health?.()||{};
      const deepRssBytes=currentRadar8RssBytes();
      const deepConcurrency=adaptiveRadar8DeepConcurrency(
        this.config.deepConcurrency,deepCacheHealthForConcurrency,deepRestHealthForConcurrency,deepTargets.length,deepRssBytes
      );
      const deepScanStartedAt=this.clock();
      const deepWaitBySymbol=new Map();
      const scanned=await boundedMap(deepTargets,deepConcurrency,async micro=>{
        const row=micro.row,fast=fastBySymbol.get(row.symbol)||{},entry=journeyEntries.get(row.symbol);
        const deepStarted=this.clock(),lane=micro._selection_lane||'score';
        const deepSchedulerStarted=this.scheduler.started('DEEP',row.symbol,{cycle,at:deepStarted,lane,
          reasonCode:schedulerLaneReason(lane,'DEEP'),fastSeenAt,
          extra:{micro_score:micro.micro_fingerprint?.score??null,micro_scan_wait_ms:Number(micro.scheduler_wait_ms)||0}});
        deepWaitBySymbol.set(row.symbol,deepSchedulerStarted.wait_ms);
        if(entry)entry.deep_scan_started_at=deepStarted;
        try{
          const evidence=await awaitCycleStep(this.deepScan(row,fast,marketContext,micro,candles=>{
            journeyDeepCandlesBySymbol.set(row.symbol,candles);
            if(entry)for(const tf of ['1m','5m','15m','1h','4h'])entry.candles_used[tf]=candles[tf]??INCOMPLETE;
          }),'DEEP_SCAN:'+row.symbol),fp=micro.micro_fingerprint;
          const deepCompleted=this.clock();
          if(entry){entry.deep_scan_completed_at=deepCompleted;entry.deep_scan_status='COMPLETED';}
          journeyDeepBySymbol.set(row.symbol,{evidence,micro,deep_started_at:deepStarted,deep_completed_at:deepCompleted});
          if(evidence.activity_shock?.detected===true)this.fastShockPendingUntil.delete(row.symbol);
          const microScore=hasFiniteNumber(fp?.score)?Number(fp.score):null;
          const deepScore=hasFiniteNumber(evidence.early_expansion_score)?Number(evidence.early_expansion_score):null;
          const promoted=fp?.eligible===true&&microScore!==null;
          const finalScore=promoted?Math.max(deepScore??0,microScore):deepScore;
          const signalScoreSource=finalScore===null?null:
            promoted&&deepScore!==null&&microScore===deepScore?'DEEP_AND_ELIGIBLE_MICRO_FINGERPRINT':
            promoted&&(deepScore===null||microScore>deepScore)?'ELIGIBLE_MICRO_FINGERPRINT':
            deepScore!==null?'DEEP_EARLY_EXPANSION_SCORE':null;
          const sourceScoreStatus=microScore===null?'SOURCE_SCORE_MISSING':
            promoted?'MICRO_FINGERPRINT_SCORE_QUALIFIED':'MICRO_FINGERPRINT_SCORE_UNQUALIFIED';
          const finalBand=evidence.pre_expansion_stage||evidence.decision_band;
          const latestClosedMicroOne=(Array.isArray(micro?.oneMinute)?micro.oneMinute:[])
            .filter(c=>c?.closed===true&&hasFiniteNumber(c.closeTime)).at(-1)||null;
          const latestClosedMicroFive=(Array.isArray(micro?.fiveMinute)?micro.fiveMinute:[])
            .filter(c=>c?.closed===true&&hasFiniteNumber(c.closeTime)).at(-1)||null;
          const watchCloseTime=hasFiniteNumber(latestClosedMicroOne?.closeTime)?Number(latestClosedMicroOne.closeTime):
            hasFiniteNumber(latestClosedMicroFive?.closeTime)?Number(latestClosedMicroFive.closeTime):null;
          const earlyFlowWatch=isConfirmedEarlyFlowWatchCandidate({
            row,fast,microFingerprint:fp,decisionBand:finalBand,
            dataQuality:evidence.data_quality,dataStale:evidence.data_stale,
            closedCandleCloseTime:watchCloseTime
          },this.config);
          const earlyFlowWatchEvidence=earlyFlowWatch?{
            closed_candle_close_time:watchCloseTime,
            observed_ticker_at:hasFiniteNumber(fast?.at)?Number(fast.at):null,
            fast_price_change_pct:hasFiniteNumber(fast?.price_change_pct)?Number(fast.price_change_pct):null,
            fast_price_acceleration_pct:hasFiniteNumber(fast?.price_acceleration_pct)?Number(fast.price_acceleration_pct):null,
            volume_accel_ratio:hasFiniteNumber(fast?.volume_accel_ratio)?Number(fast.volume_accel_ratio):null,
            trade_accel_ratio:hasFiniteNumber(fast?.trade_accel_ratio)?Number(fast.trade_accel_ratio):null,
            quote_volume_delta:hasFiniteNumber(fast?.volume_delta_quote)?Number(fast.volume_delta_quote):null,
            trade_delta:hasFiniteNumber(fast?.trade_delta)?Number(fast.trade_delta):null,
            micro_score:hasFiniteNumber(fp?.score)?Number(fp.score):null,
            confirmation_count:hasFiniteNumber(fp?.confirmation_count)?Number(fp.confirmation_count):null,
            rvol_1m:hasFiniteNumber(fp?.metrics?.rvol_1m)?Number(fp.metrics.rvol_1m):null,
            rvol_5m:hasFiniteNumber(fp?.metrics?.rvol_5m)?Number(fp.metrics.rvol_5m):null,
            trade_rvol_1m:hasFiniteNumber(fp?.metrics?.trade_rvol_1m)?Number(fp.metrics.trade_rvol_1m):null,
            trade_rvol_5m:hasFiniteNumber(fp?.metrics?.trade_rvol_5m)?Number(fp.metrics.trade_rvol_5m):null,
            acceleration_1m_pct:hasFiniteNumber(fp?.metrics?.acceleration_1m_pct)?Number(fp.metrics.acceleration_1m_pct):null,
            acceleration_5m_pct:hasFiniteNumber(fp?.metrics?.acceleration_5m_pct)?Number(fp.metrics.acceleration_5m_pct):null,
            return_1m:hasFiniteNumber(fp?.metrics?.return_1m)?Number(fp.metrics.return_1m):null,
            return_5m:hasFiniteNumber(fp?.metrics?.return_5m)?Number(fp.metrics.return_5m):null,
            closed_candles_only:true
          }:null;
          const incomplete=finalBand==='DATA_INSUFFICIENT'||finalBand==='INCOMPLETE'||
            evidence.data_stale===true||!hasFiniteNumber(evidence.data_quality)||
            Number(evidence.data_quality)<Number(this.config.minDataQuality);
          this.scheduler.finished('DEEP',row.symbol,{cycle,at:deepCompleted,startedAt:deepStarted,
            outcome:incomplete?'INCOMPLETE':'COMPLETED',lane,
            reasonCode:incomplete?'DEEP_DATA_INCOMPLETE':
              (alertEligible({...evidence,early_expansion_score:finalScore,decision_band:finalBand},this.config)?'SIGNAL_EVALUATED':'NO_SIGNAL_NOT_A_FAILURE'),
            failureCounted:false,fastSeenAt,
            extra:{decision_band:finalBand||null,score_available:hasFiniteNumber(finalScore),data_stale:Boolean(evidence.data_stale),
              micro_scan_wait_ms:Number(micro.scheduler_wait_ms)||0,deep_scan_wait_ms:deepSchedulerStarted.wait_ms}});
          return {
            symbol:row.symbol,last_price:row.lastPrice,price_change_24h:row.priceChange24h,
            detected_candle_close_time:watchCloseTime,
            closed_candles_only:fp?.closed_candles_only===true&&hasFiniteNumber(watchCloseTime),
            low_liquidity_burst_bypass:micro.row?._low_liquidity_burst_bypass===true,
            early_flow_watch:earlyFlowWatch,early_flow_watch_evidence:earlyFlowWatchEvidence,
            quiet_base_scan_latency_ms:hasFiniteNumber(entry?.fast_scan_at)?Math.max(0,deepStarted-Number(entry.fast_scan_at)):null,
            early_expansion_score:finalScore!==null?Number(finalScore.toFixed(1)):null,
            signal_score_source:signalScoreSource,micro_fingerprint_score:microScore,
            micro_fingerprint_eligible:fp?.eligible===true,source_score_status:sourceScoreStatus,
            decision_band:finalBand,pre_expansion_stage:finalBand,pre_expansion_fingerprint:evidence.pre_expansion_fingerprint,
            activity_shock:evidence.activity_shock??fp?.activity_shock??null,
            data_quality:evidence.data_quality,liquidity_quality:evidence.liquidity_quality,data_stale:evidence.data_stale,
            metrics:evidence.metrics,micro_fingerprint:fp,
            volume_metrics:{rvol_1m:evidence.metrics.rvol_1m,rvol_5m:evidence.metrics.rvol_5m,rvol_15m:evidence.metrics.rvol_15m,quote_rvol_5m:evidence.metrics.quote_rvol_5m,fast_volume_acceleration:fast.volume_accel_ratio},
            liquidity_metrics:{liquidity_quality:evidence.liquidity_quality,spread_bps:evidence.metrics.spread_bps,orderbook_imbalance:evidence.metrics.orderbook_imbalance,depth_notional:evidence.metrics.depth_notional},
            structure_metrics:evidence.structure_metrics,strategy_evidence:evidence.strategy_evidence,trigger_evidence:evidence.trigger_evidence,
            risk_flags:[...(evidence.risk_flags||[]),...(fp?.risk_flags||[])],reason_codes:[...(evidence.reason_codes||[]),...(fp?.reasons||[])],
            invalidation:evidence.invalidation,estimated_lead_time:evidence.estimated_lead_time,source:sourceList([evidence.source,tickerSource,micro.source]),coverage:null,
            paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',forensic_evidence_score:evidence.forensic_evidence_score,market_regime:evidence.market_regime
          };
        }catch(e){
          const deepCompleted=this.clock();
          this.failedTotal++;this.noteError(e,'deep-row');
          this.scheduler.finished('DEEP',row.symbol,{cycle,at:deepCompleted,startedAt:deepStarted,outcome:'FAILED',lane,
            reasonCode:'DEEP_SCAN_EXCEPTION',failureCounted:true,fastSeenAt,
            extra:{error:String(e?.message??e),micro_scan_wait_ms:Number(micro.scheduler_wait_ms)||0,
              deep_scan_wait_ms:deepWaitBySymbol.get(row.symbol)}});
          if(entry){entry.deep_scan_completed_at=deepCompleted;entry.deep_scan_status='FAILED';entry.decision='DATA_INSUFFICIENT';entry.rejection_reason=String(e?.message??e);}
          journeyDeepBySymbol.set(row.symbol,{failed:true,error:String(e?.message??e),deep_started_at:deepStarted,deep_completed_at:deepCompleted,micro});
          return {symbol:row.symbol,failed:true,error:String(e?.message??e),decision_band:'DATA_INSUFFICIENT',data_quality:0,micro_fingerprint:micro.micro_fingerprint,source:sourceList([tickerSource,micro.source])};
        }
      });
      phaseTimings.deep_scan_ms=Math.max(0,this.clock()-deepScanStartedAt);
      const ok=scanned.filter(x=>x&&!x.failed),deepFailures=scanned.length-ok.length,deepScannedTotal=ok.length;
      const failedSymbols=scanned.filter(x=>x?.failed).map(x=>x.symbol);
      for(const failed of scanned.filter(x=>x?.failed)){
        const symbol=String(failed.symbol||'').toUpperCase();
        if(priorDeepCycles.has(symbol))this.lastDeepScanCycleBySymbol.set(symbol,priorDeepCycles.get(symbol));
        else this.lastDeepScanCycleBySymbol.delete(symbol);
      }
      const deepSelectedSet=new Set(deepTargets.map(x=>selectionSymbol(x)).filter(Boolean));
      const microCompletedSet=new Set(microScanned.filter(x=>x&&!x.failed&&x.row?.symbol).map(x=>x.row.symbol));
      for(const row of eligible){
        const entry=journeyEntries.get(row.symbol);
        if(!entry)continue;
        const microResult=journeyMicroBySymbol.get(row.symbol);
        if(microResult&&!microResult.failed){
          entry.micro_fingerprint=normalizeMissing(microResult.micro_fingerprint||INCOMPLETE);
          ensureRadar8ScoreContainer(entry).micro_score=hasFiniteNumber(microResult.micro_fingerprint?.score)?Number(microResult.micro_fingerprint.score):INCOMPLETE;
        }
        if(!deepSelectedSet.has(row.symbol)&&selectedMicroSet.has(row.symbol)&&microCompletedSet.has(row.symbol)){
          const fp=microResult?.micro_fingerprint;
          if(!hasFiniteNumber(fp?.score)){
            entry.decision='DATA_INSUFFICIENT';
            entry.rejection_reason='MICRO_FINGERPRINT_SCORE_MISSING';
          }else{
            entry.decision='MICRO_ONLY_NO_DEEP_SLOT';
            entry.rejection_reason='NOT_SELECTED_FOR_DEEP_SCAN_THIS_CYCLE';
          }
        }
      }
      for(const result of scanned){
        const entry=journeyEntries.get(result?.symbol);
        if(!entry)continue;
        if(result.failed){
          entry.decision='DATA_INSUFFICIENT';entry.rejection_reason=result.error||'DEEP_SCAN_FAILED';
          entry.deep_analysis={status:INCOMPLETE,error:result.error||'DEEP_SCAN_FAILED'};
          continue;
        }
        const band=String(result.pre_expansion_stage||result.decision_band||'DATA_INSUFFICIENT');
        entry.decision=band;
        entry.deep_analysis={
          early_expansion_score:hasFiniteNumber(result.early_expansion_score)?Number(result.early_expansion_score):INCOMPLETE,
          micro_fingerprint_score:hasFiniteNumber(result.micro_fingerprint_score)?Number(result.micro_fingerprint_score):INCOMPLETE,
          micro_fingerprint_eligible:result.micro_fingerprint_eligible===true,
          data_quality:hasFiniteNumber(result.data_quality)?Number(result.data_quality):INCOMPLETE,
          liquidity_quality:hasFiniteNumber(result.liquidity_quality)?Number(result.liquidity_quality):INCOMPLETE,
          data_stale:typeof result.data_stale==='boolean'?result.data_stale:INCOMPLETE,
          metrics:normalizeMissing(result.metrics||INCOMPLETE),structure_metrics:normalizeMissing(result.structure_metrics||INCOMPLETE),
          strategy_evidence:normalizeMissing(result.strategy_evidence||INCOMPLETE),trigger_evidence:normalizeMissing(result.trigger_evidence||INCOMPLETE),
          quiet_base_pre_expansion:normalizeMissing(result.pre_expansion_fingerprint?.quiet_base_pre_expansion||INCOMPLETE),
          quiet_base_scan_latency_ms:hasFiniteNumber(result.quiet_base_scan_latency_ms)?Number(result.quiet_base_scan_latency_ms):INCOMPLETE,
          risk_flags:result.risk_flags||[],reason_codes:result.reason_codes||[],
          invalidation:result.invalidation||INCOMPLETE,market_regime:result.market_regime||INCOMPLETE,
          source:result.source||INCOMPLETE
        };
        entry.radar_scores.RADAR_8={
          fast_score:entry.radar_scores.RADAR_8?.fast_score??INCOMPLETE,
          micro_score:hasFiniteNumber(result.micro_fingerprint_score)?Number(result.micro_fingerprint_score):INCOMPLETE,
          deep_score:hasFiniteNumber(result.early_expansion_score)?Number(result.early_expansion_score):INCOMPLETE,
          final_score:hasFiniteNumber(result.early_expansion_score)?Number(result.early_expansion_score):INCOMPLETE
        };
        const other=Array.isArray(result.reason_codes)?result.reason_codes:[];
        entry.rejection_reason=band==='NO_SIGNAL'?'BELOW_EARLY_EXPANSION_THRESHOLD':
          band==='ALREADY_EXTENDED'?'ANTI_CHASE_ALREADY_EXTENDED':
          band==='HIGH_RISK_PUMP'?'HIGH_RISK_PUMP_FILTER':
          band==='DATA_INSUFFICIENT'?'DATA_OR_LIQUIDITY_GATE':
          result.micro_fingerprint_eligible!==true?'MICRO_FINGERPRINT_NOT_QUALIFIED':
          other.length?INCOMPLETE:INCOMPLETE;
      }
      const coverage=buildEarlyExpansionUniverseCoverage({expectedSymbols:expected,receivedSymbols,eligibleTotal:eligible.length,fastScannedTotal:eligible.length,scannedTotal:eligible.length,deepScannedTotal,skippedTotal:Math.max(0,eligible.length-deepScannedTotal),failedTotal:deepFailures,failedSymbols,quote:q,minQuoteVolume24h:this.config.minQuoteVolume24h});
      coverage.btc_five_minute_cache_hit=btcFiveMinuteCacheHit;
      coverage.btc_five_minute_context_cache_hit=this.cachedBtcFiveMinuteContext!==null&&btcFiveMinuteContextCacheHit;
      coverage.btc_one_hour_context_cache_hit=btcOneHourContextCacheHit;
      coverage.micro_scanned_total=microScanned.filter(x=>x&&!x.failed).length;coverage.micro_scan_candidates=selected.length;
      coverage.micro_candidate_target=Math.min(Math.max(1,Math.trunc(this.config.microScanCandidates||36)),eligible.length);
      coverage.micro_candidate_shortfall=Math.max(0,coverage.micro_candidate_target-selected.length);
      coverage.micro_quiet_selected_total=selected.filter(x=>x._selection_lane==='quiet'||x._selection_lane==='fill_quiet').length;
      coverage.micro_rotation_selected_total=selected.filter(x=>x._selection_lane==='rotation'||x._selection_lane==='fill_rotation').length;
      coverage.micro_exceptional_bypass_total=selected.filter(x=>x._selection_lane==='exceptional').length;coverage.rotation_cycle=cycle;
      const deepPool=microScanned.filter(x=>x&&!x.failed&&selectionSymbol(x)&&hasFiniteNumber(x.micro_fingerprint?.score));
      const completedDeepSymbols=new Set(scanned.filter(x=>x&&!x.failed).map(x=>String(x.symbol||'').toUpperCase()));
      for(const symbol of completedDeepSymbols){
        const entry=journeyEntries.get(symbol),stamp=Number(entry?.deep_scan_completed_at);
        if(Number.isFinite(stamp))this.lastDeepAtBySymbol.set(symbol,stamp);
      }
      coverage.deep_candidate_pool_total=new Set(deepPool.map(selectionSymbol)).size;
      coverage.deep_candidate_target=Math.min(Number(this.lastDeepCandidateTarget?.effective)||Math.max(1,Math.trunc(this.config.deepCandidates||18)),coverage.deep_candidate_pool_total);
      coverage.deep_candidate_target_configured=Math.max(1,Math.trunc(this.config.deepCandidates||18));
      const deepEligibleSymbols=eligible
        .map(row=>String(row?.symbol||'').trim().toUpperCase())
        .filter(symbol=>isDirectionalCandidateSymbol(symbol));
      const deepScannedUniqueTotal=deepEligibleSymbols.reduce((total,symbol)=>
        total+(Number(this.lastDeepAtBySymbol.get(symbol)||0)>0?1:0),0);
      coverage.deep_eligible_total=deepEligibleSymbols.length;
      coverage.deep_scanned_unique_total=deepScannedUniqueTotal;
      coverage.deep_unscanned_eligible_total=Math.max(0,deepEligibleSymbols.length-deepScannedUniqueTotal);
      coverage.deep_market_coverage_ratio=deepEligibleSymbols.length
        ?deepScannedUniqueTotal/deepEligibleSymbols.length:0;
      coverage.deep_scan_cycles_remaining_estimate=coverage.deep_unscanned_eligible_total
        ?Math.ceil(coverage.deep_unscanned_eligible_total/Math.max(1,coverage.deep_candidate_target)):0;
      coverage.deep_candidate_target_previous_cycle_ms=this.lastDeepCandidateTarget?.previous_cycle_duration_ms??null;
      coverage.deep_candidates_requested=deepTargets.length;coverage.deep_candidate_shortfall=Math.max(0,coverage.deep_candidate_target-deepTargets.length);
      coverage.deep_quiet_selected_total=deepTargets.filter(x=>x._selection_lane==='quiet'||x._selection_lane==='fill_quiet').length;
      coverage.deep_rotation_selected_total=deepTargets.filter(x=>x._selection_lane==='rotation'||x._selection_lane==='fill_rotation').length;
      coverage.deep_exceptional_bypass_total=deepTargets.filter(x=>x._selection_lane==='exceptional').length;
      coverage.deep_timeframe_cache_hits_total=this.deepCandleCacheHitTotal-deepCacheHitStart;
      coverage.deep_timeframe_cache_misses_total=this.deepCandleCacheMissTotal-deepCacheMissStart;
      coverage.deep_timeframe_cache_entries=this.deepCandleWindowCache.size;
      coverage.micro_scan_coverage_ratio=eligible.length?coverage.micro_scanned_total/eligible.length:0;
      coverage.micro_five_minute_cache_hits_total=microScanned.filter(x=>x&&!x.failed&&x.five_minute_cache_hit===true).length;
      coverage.micro_five_minute_cache_fallbacks_total=microScanned.filter(x=>x&&!x.failed&&x.five_minute_cache_hit!==true).length;
      coverage.micro_effective_concurrency=microConcurrency;
      coverage.micro_concurrency_inputs=microConcurrencyInputs;
      coverage.micro_burst_priority_slots_configured=Math.max(0,Math.trunc(this.config.exceptionalRotationBypassSlots??5));
      coverage.micro_burst_priority_mode='CLOSED_1M_5M_ACTIVITY_BURST';
      coverage.deep_effective_concurrency=deepConcurrency;
      coverage.discovery_mode='TICKER_ALL + ROTATING_1M_5M_MICRO + DEEP_15M_1H_4H_DEPTH';
      this.lastCoverage=coverage;this.failedSymbols=[...new Set(failedSymbols)];
      const runtimeMemoryUsage=typeof process!=='undefined'&&typeof process.memoryUsage==='function'?process.memoryUsage():{};
      const runtimeMemoryBytes={
        rss:Number(runtimeMemoryUsage.rss)||null,heap_used:Number(runtimeMemoryUsage.heapUsed)||null,
        heap_total:Number(runtimeMemoryUsage.heapTotal)||null,external:Number(runtimeMemoryUsage.external)||null,
        array_buffers:Number(runtimeMemoryUsage.arrayBuffers)||null
      };
      this.logger.info?.('[RADARX_SCAN_COVERAGE] '+JSON.stringify({
        radar:'RADAR_8',build_version:'Build 224',quote:q,observed_at:new Date(now).toISOString(),
        rotation_cycle:coverage.rotation_cycle,
        expected_total:coverage.expected_total,received_total:coverage.received_total,
        missing_ticker_total:coverage.missing_ticker_total,eligible_total:coverage.eligible_total,
        fast_scanned_total:coverage.fast_scanned_total,micro_scan_candidates:coverage.micro_scan_candidates,
        micro_scanned_total:coverage.micro_scanned_total,deep_candidate_target:coverage.deep_candidate_target,
        deep_candidate_target_configured:coverage.deep_candidate_target_configured,
        deep_candidate_target_previous_cycle_ms:coverage.deep_candidate_target_previous_cycle_ms,
        deep_candidates_requested:coverage.deep_candidates_requested,
        deep_scanned_total:coverage.deep_scanned_total,
        deep_eligible_total:coverage.deep_eligible_total,
        deep_scanned_unique_total:coverage.deep_scanned_unique_total,
        deep_unscanned_eligible_total:coverage.deep_unscanned_eligible_total,
        deep_market_coverage_ratio:coverage.deep_market_coverage_ratio,
        deep_scan_cycles_remaining_estimate:coverage.deep_scan_cycles_remaining_estimate,
        skipped_total:coverage.skipped_total,
        failed_total:coverage.failed_total,coverage_ratio:coverage.coverage_ratio,
        deep_coverage_ratio:coverage.deep_coverage_ratio,
        micro_five_minute_cache_hits_total:coverage.micro_five_minute_cache_hits_total,
        micro_five_minute_cache_fallbacks_total:coverage.micro_five_minute_cache_fallbacks_total,
        micro_effective_concurrency:coverage.micro_effective_concurrency,
        micro_concurrency_inputs:coverage.micro_concurrency_inputs,
        micro_burst_priority_slots_configured:coverage.micro_burst_priority_slots_configured,
        micro_burst_priority_mode:coverage.micro_burst_priority_mode,
        deep_effective_concurrency:coverage.deep_effective_concurrency,
        deep_timeframe_cache_hits_total:coverage.deep_timeframe_cache_hits_total,
        deep_timeframe_cache_misses_total:coverage.deep_timeframe_cache_misses_total,
        deep_timeframe_cache_entries:coverage.deep_timeframe_cache_entries,
        btc_five_minute_cache_hit:btcFiveMinuteCacheHit,
        btc_five_minute_context_cache_hit:btcFiveMinuteContextCacheHit,
        btc_one_hour_context_cache_hit:btcOneHourContextCacheHit,
        runtime_memory_bytes:runtimeMemoryBytes,
        quiet_selected_total:coverage.micro_quiet_selected_total,
        rotation_selected_total:coverage.micro_rotation_selected_total,
        exceptional_bypass_total:coverage.micro_exceptional_bypass_total,
        candidate_shortfall:coverage.micro_candidate_shortfall,
        failed_symbols:this.failedSymbols.slice(0,25),
        paper_trading:true,real_order_execution:false
      }));
      for(const item of ok)item.coverage=coverage;
      ok.sort((a,b)=>(Number.isFinite(Number(b.early_expansion_score))?Number(b.early_expansion_score):-1)-(Number.isFinite(Number(a.early_expansion_score))?Number(a.early_expansion_score):-1)||Number(b.micro_fingerprint?.score||-1)-Number(a.micro_fingerprint?.score||-1)||a.symbol.localeCompare(b.symbol));
      this.latestCandidates=ok.slice(0,Math.max(1,Math.min(100,Number(this.config.returnLimit??100))));
      const evaluationObservations=ok.map(candidate=>({
        id:'RADAR8:'+candidate.symbol+':'+now+':'+String(candidate.pre_expansion_stage||candidate.decision_band),
        radar:'EARLY_EXPANSION_RADAR',radar_name:'Radar 8 — البرق',symbol:candidate.symbol,
        price:candidate.last_price,price_change_24h:candidate.price_change_24h,
        // Measurement-only metadata: preserve the radar's existing score without changing its decision.
        early_expansion_score:candidate.early_expansion_score,
        signal_score_source:candidate.signal_score_source,
        source_score:candidate.micro_fingerprint_score,
        source_score_type:'MICRO_FINGERPRINT_SCORE',
        source_score_eligible:candidate.micro_fingerprint_eligible===true&&candidate.low_liquidity_burst_bypass!==true,
        source_score_status:candidate.low_liquidity_burst_bypass===true?
          'LOW_LIQUIDITY_BURST_WATCH_ONLY':candidate.source_score_status,
        low_liquidity_burst_bypass:candidate.low_liquidity_burst_bypass===true,
        pre_expansion_stage:candidate.pre_expansion_stage||candidate.decision_band,
        decision_band:candidate.decision_band,data_quality:candidate.data_quality,
        data_stale:candidate.data_stale,closed_candles_only:true,
        reason_codes:candidate.reason_codes||[],risk_flags:candidate.risk_flags||[],
        metrics:candidate.metrics||{},strategy_evidence:candidate.strategy_evidence||{},
        quiet_base_pre_expansion:candidate.pre_expansion_fingerprint?.quiet_base_pre_expansion||null,
        quiet_base_scan_latency_ms:hasFiniteNumber(candidate.quiet_base_scan_latency_ms)?Number(candidate.quiet_base_scan_latency_ms):null,
        market_regime:candidate.market_regime,source:candidate.source,detected_at:now
      }));
      // Outcome tracking is measurement-only. Queue it durably in the background
      // so a busy/slow outcome ledger cannot cancel market discovery or suppress alerts.
      // Scan Journey and the actionable-alert archive remain on their own durable paths.
      const signalArchiveStartedAt=this.clock();
      const outcomeQueue=this.preExpansionOutcomeRecorder.enqueue(evaluationObservations,{now,marketContext});
      phaseTimings.signal_archive_ms=Math.max(0,this.clock()-signalArchiveStartedAt);
      phaseTimings.signal_archive_queued=Number(outcomeQueue.queued_now)||0;
      phaseTimings.signal_archive_pending=Number(outcomeQueue.pending_count)||0;
      const notificationStartedAt=this.clock();
      let alertsThisCycle=0;
      const previousActivityShockKeys=new Set(historyAlerts.filter(x=>x?.activity_shock?.detected===true)
        .map(x=>'RADAR8_ACTIVITY_SHOCK:'+String(x?.symbol||'').toUpperCase()+':'+Number(x?.activity_shock?.detected_candle_close_time||0)));
      for(const candidate of ok){
        const alert=buildEarlyExpansionAlert(candidate,now),
          eligibleAlert=isEarlyExpansionCandidateAlertEligible(candidate,this.config);
        const shock=candidate.activity_shock;
        if(!eligibleAlert&&shock?.detected===true&&shock.watch_only===true&&Number(shock.score)>=Number(this.config.minActivityShockScore??76)&&
          Number(candidate.data_quality)>=Number(this.config.minDataQuality??70)&&candidate.data_stale!==true){
          const symbol=String(candidate.symbol||'').toUpperCase();
          const closeTime=Number(shock.detected_candle_close_time)||now;
          const shockKey='RADAR8_ACTIVITY_SHOCK:'+symbol+':'+closeTime;
          const lastAt=Number(this.lastActivityShockAt.get(symbol)||0);
          this.activityShockTimestamps=this.activityShockTimestamps.filter(t=>Number(t)>now-60*60*1000);
          if(!previousActivityShockKeys.has(shockKey)&&this.lastActivityShockKeyBySymbol.get(symbol)!==shockKey&&
             now-lastAt>=Number(this.config.activityShockCooldownMs??45*60*1000)&&
             this.activityShockTimestamps.length<Number(this.config.maxActivityShockAlertsPerHour??6)){
            const watchAlert=buildActivityShockWatchAlert(candidate,now);
             // This stays monitor-only but is visible in the alert feed; push is attempted
             // only when a notification provider is explicitly enabled.
             const watchStatus=await awaitCycleStep(this.recordWatchOnlyAlert(watchAlert,'ACTIVITY_SHOCK_WATCH_TRACE'),'ACTIVITY_SHOCK_NOTIFICATION:'+symbol);
             if(watchStatus.stored)watchAlertsThisCycle++;
             const journeyEntry=journeyEntries.get(symbol);
            if(journeyEntry){
              journeyEntry.notification_status=watchStatus.pushStatus;
              journeyEntry.notification_gate_rejection_reason='WATCH_ONLY_NOT_ENTRY_ELIGIBLE';
              journeyEntry.alert_id=String(watchAlert.id||INCOMPLETE);
            }
            if(watchStatus.stored){this.lastActivityShockAt.set(symbol,now);this.lastActivityShockKeyBySymbol.set(symbol,shockKey);
            this.activityShockTimestamps.push(now);previousActivityShockKeys.add(shockKey);}
          }
        }
        const quietBaseFingerprint=candidate?.pre_expansion_fingerprint?.quiet_base_pre_expansion;
        const quietBaseRiskFlags=Array.isArray(candidate?.risk_flags)?candidate.risk_flags:[];
        const quietBaseBlockingRisk=quietBaseRiskFlags.some(flag=>
          /ALREADY_EXTENDED|HIGH_RISK|RECENT_FAKEOUT|STALE_DATA|DATA_STALE|DATA_GAP|FUTURE_DATA|WIDE_SPREAD|ORDERBOOK_UNAVAILABLE|HISTORICAL_FOLLOWTHROUGH_WEAK|DATA_INSUFFICIENT/i.test(String(flag)));
        const quietBaseLiquidity=Number(candidate?.liquidity_quality_live??candidate?.liquidity_quality);
        const quietBaseWatchQualified=!eligibleAlert&&
          quietBaseFingerprint?.watch_only===true&&
          quietBaseFingerprint?.reason==='QUIET_BASE_NEAR_MISS_BUY_FLOW_TRANSITION'&&
          candidate?.data_stale!==true&&
          Number(candidate?.data_quality)>=Number(this.config.minDataQuality??70)&&
          Number.isFinite(quietBaseLiquidity)&&
          quietBaseLiquidity>=Number(this.config.minLiquidityQuality??60)&&
          !quietBaseBlockingRisk&&
          candidate?.pre_expansion_stage!=='ALREADY_EXTENDED';
        if(quietBaseWatchQualified&&candidate.activity_shock?.detected!==true&&candidate.early_flow_watch!==true){
          const symbol=String(candidate.symbol||'').trim().toUpperCase();
          const watchAlert=buildQuietBaseWatchAlert(candidate,now);
          const watchKey=String(watchAlert.id||'');
          const lastAt=Number(this.lastQuietBaseWatchAt.get(symbol)||0);
          const cooldown=Math.max(0,Number(this.config.quietBaseWatchCooldownMs??15*60*1000));
          if(!previousQuietBaseWatchKeys.has(watchKey)&&
             this.lastQuietBaseWatchKeyBySymbol.get(symbol)!==watchKey&&
             now-lastAt>=cooldown){
            const watchStatus=await awaitCycleStep(this.recordWatchOnlyAlert(watchAlert,'QUIET_BASE_PRE_EXPANSION_TRACE'),'QUIET_BASE_NOTIFICATION:'+symbol);
            if(watchStatus.stored||watchStatus.pushAttempted){
              this.lastQuietBaseWatchAt.set(symbol,now);
              this.lastQuietBaseWatchKeyBySymbol.set(symbol,watchKey);
              previousQuietBaseWatchKeys.add(watchKey);
              watchAlertsThisCycle++;
              const journeyEntry=journeyEntries.get(symbol);
              if(journeyEntry){
                journeyEntry.notification_status=watchStatus.pushStatus;
                journeyEntry.notification_gate_rejection_reason='WATCH_ONLY_NOT_ENTRY_ELIGIBLE';
                journeyEntry.alert_id=watchKey;
                journeyEntry.alert_stage='WATCH_EARLY';
              }
            }
          }
        }
        if(!eligibleAlert&&candidate.early_flow_watch===true&&candidate.activity_shock?.detected!==true){
          const symbol=String(candidate.symbol||'').trim().toUpperCase();
          const watchAlert=buildEarlyFlowWatchAlert(candidate,now);
          const watchKey=String(watchAlert.id||'');
          const lastAt=Number(this.lastEarlyFlowWatchAt.get(symbol)||0);
          const cooldown=Math.max(0,Number(this.config.earlyFlowWatchCooldownMs??10*60*1000));
          if(!previousEarlyFlowWatchKeys.has(watchKey)&&this.lastEarlyFlowWatchKeyBySymbol.get(symbol)!==watchKey&&
             now-lastAt>=cooldown){
            const watchStatus=await awaitCycleStep(this.recordWatchOnlyAlert(watchAlert,'EARLY_FLOW_WATCH_TRACE'),'EARLY_FLOW_NOTIFICATION:'+symbol);
            if(watchStatus.stored){
              this.lastEarlyFlowWatchAt.set(symbol,now);
              this.lastEarlyFlowWatchKeyBySymbol.set(symbol,watchKey);
              previousEarlyFlowWatchKeys.add(watchKey);
              watchAlertsThisCycle++;
              const journeyEntry=journeyEntries.get(symbol);
              if(journeyEntry){
                journeyEntry.notification_status=watchStatus.pushStatus;
                journeyEntry.notification_gate_rejection_reason='WATCH_ONLY_NOT_ENTRY_ELIGIBLE';
                journeyEntry.alert_id=watchKey;
                journeyEntry.alert_stage='WATCH_EARLY';
              }
            }
          }
        }
        const previousScore=this.lastAlertScore.get(candidate.symbol)||null,bandChanged=this.lastBand.get(candidate.symbol)!==candidate.decision_band;
        if(eligibleAlert&&(bandChanged||previousScore==null||candidate.early_expansion_score-previousScore>=this.config.minRealertScoreDelta)){
          const last=this.lastAlertAt.get(candidate.symbol),local=localAlertCooldown(last,now,this.config.alertCooldownMs);
          if(local.allowed){
            alert.coverage=candidate.coverage;alert.micro_fingerprint=candidate.micro_fingerprint;
            const ng=evaluateRadarNotificationGate(alert,{now});alert.notification_gate=ng;
            const journeyGateEntry=journeyEntries.get(candidate.symbol);
            if(journeyGateEntry){
              journeyGateEntry.notification_gate_evaluated_at=this.clock();
              journeyGateEntry.notification_gate=normalizeMissing(ng);
              if(!ng.eligible){
                journeyGateEntry.notification_status='BLOCKED_BY_NOTIFICATION_GATE';
                journeyGateEntry.notification_gate_rejection_reason=normalizeMissing(ng.reasons||ng.reason||'NOT_ELIGIBLE');
              }
            }
            if(ng.eligible){
              this.lastAlertAt.set(candidate.symbol,now);this.lastAlertScore.set(candidate.symbol,candidate.early_expansion_score);this.lastBand.set(candidate.symbol,candidate.decision_band);
              await awaitCycleStep(this.store.appendEarlyExpansionAlert(alert),'ALERT_ARCHIVE:'+candidate.symbol);
              if(typeof this.store.appendEarlyExpansionEvent==='function')await awaitCycleStep(this.store.appendEarlyExpansionEvent({...alert,event_type:'EARLY_EXPANSION_ALERT_TRACE'}),'ALERT_EVENT_ARCHIVE:'+candidate.symbol);
              const journeyEntry=journeyEntries.get(candidate.symbol);
              if(journeyEntry){
                journeyEntry.notification_attempted_at=this.clock();journeyEntry.notification_status='PUSH_REQUEST_PENDING';
                journeyEntry.alert_id=String(alert.id||INCOMPLETE);journeyEntry.alert_stage=String(alert.pre_expansion_stage||alert.decision_band||INCOMPLETE);
              }
              if(this.pushManager?.notifyRadarAlert){
                await awaitCycleStep(this.pushManager.notifyRadarAlert(alert),'PUSH_NOTIFICATION:'+candidate.symbol);
                if(journeyEntry){journeyEntry.notification_request_resolved_at=this.clock();journeyEntry.notification_status='PUSH_REQUEST_RESOLVED_DELIVERY_UNCONFIRMED';}
              }
              rememberRadarAlert(alert,now);this.alertCount++;alertsThisCycle++;
            }
          }
        }
        if(!this.lastBand.has(candidate.symbol)||bandChanged)this.lastBand.set(candidate.symbol,candidate.decision_band);
      }
      phaseTimings.notification_ms=Math.max(0,this.clock()-notificationStartedAt);
      assertCycleActive('CYCLE_COMPLETION');
      this.scans++;this.lastScanAtMs=now;this.lastError=null;
      this.lastResult={schema_version:'RADAR8_V2',radar:'EARLY_EXPANSION_RADAR',radar_name:'Radar 8 — البرق',as_of:new Date(now).toISOString(),quote:q,universe:coverage,candidates:this.latestCandidates,alerts_emitted_this_cycle:alertsThisCycle,watch_alerts_recorded_this_cycle:watchAlertsThisCycle,meta:{live:true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',source:sourceList([tickerSource]),closed_candles_only:true,fast_scan:'ALL_ELIGIBLE_TICKERS_EVERY_CYCLE',micro_scan:'ROTATING_1M_5M_ACROSS_ELIGIBLE_UNIVERSE',deep_scan:'TOP_MICRO_FINGERPRINT_PLUS_QUIET_PLUS_ROTATION',universe_scope:'ALL_ELIGIBLE_SPOT_USDT',burst_priority_mode:'CLOSED_1M_5M_ACTIVITY_BURST',burst_priority_slots:Math.max(0,Math.trunc(Number(this.config.exceptionalRotationBypassSlots??5)))}};
      const scanCompletedAt=this.clock(),scanDurationMs=Math.max(0,scanCompletedAt-scanStartedAt);
      const explicitlyTimedMs=Object.entries(phaseTimings)
        .filter(([key])=>key!=='market_micro_overlap_ms'&&key!=='other_ms')
        .reduce((sum,[,value])=>sum+Math.max(0,Number(value)||0),0);
      phaseTimings.other_ms=Math.max(0,scanDurationMs-Math.max(0,explicitlyTimedMs-phaseTimings.market_micro_overlap_ms));
      coverage.scan_started_at=new Date(scanStartedAt).toISOString();
      coverage.scan_completed_at=new Date(scanCompletedAt).toISOString();
      coverage.scan_duration_ms=scanDurationMs;
      coverage.configured_poll_ms=Math.max(0,Number(this.config.pollMs)||0);
      coverage.scan_overrun_ms=Math.max(0,scanDurationMs-coverage.configured_poll_ms);
      coverage.phase_timings_ms={...phaseTimings};
      this.lastCoverage=coverage;
      const schedulerMicroSymbols=selected.map(x=>selectionSymbol(x)).filter(Boolean);
      const schedulerDeepSymbols=deepTargets.map(x=>selectionSymbol(x)).filter(Boolean);
      const laneCounts=items=>items.reduce((out,item)=>{const lane=item._selection_lane||'unknown';out[lane]=(out[lane]||0)+1;return out;},{});
      const schedulerMicroLanes=laneCounts(selected),schedulerDeepLanes=laneCounts(deepTargets);
      const schedulerReport={radar:'RADAR_8',cycle,fast_eligible:eligible.length,
        micro_selected:schedulerMicroSymbols.length,micro_unique:new Set(schedulerMicroSymbols).size,
        micro_duplicate_count:schedulerMicroSymbols.length-new Set(schedulerMicroSymbols).size,
        deep_selected:schedulerDeepSymbols.length,deep_unique:new Set(schedulerDeepSymbols).size,
        deep_duplicate_count:schedulerDeepSymbols.length-new Set(schedulerDeepSymbols).size,
        low_liquidity_burst_candidates:underfloorBurstCandidates.map(x=>x.symbol),
        low_liquidity_burst_micro_selected:selected.filter(x=>x._low_liquidity_burst_bypass===true).map(x=>x.symbol),
        low_liquidity_burst_deep_selected:deepTargets.filter(x=>x.row?._low_liquidity_burst_bypass===true).map(selectionSymbol),
        micro_lane_counts:schedulerMicroLanes,deep_lane_counts:schedulerDeepLanes,
        micro_wait_ms:microScanned.map(x=>Number(x?.scheduler_wait_ms)||0),
        deep_wait_ms:deepTargets.map(x=>deepWaitBySymbol.get(selectionSymbol(x))??null),
        micro_symbols:schedulerMicroSymbols,deep_symbols:schedulerDeepSymbols,
        failed_total:deepFailures,paper_trading:true,real_order_execution:false};
      this.scheduler.record({stage:'CYCLE',eventType:'COMPLETED',cycle,at:scanCompletedAt,elapsedMs:scanDurationMs,
        reasonCode:'RADAR8_CYCLE_TIMINGS',extra:schedulerReport});
      this.logger.info?.('[RADARX_SCHEDULER_REPORT] '+JSON.stringify(schedulerReport));
      this.logger.info?.('[RADARX_SCAN_COMPLETE] '+JSON.stringify({
        radar:'RADAR_8',build_version:'Build 224',quote:q,rotation_cycle:coverage.rotation_cycle,
        scan_started_at:coverage.scan_started_at,scan_completed_at:coverage.scan_completed_at,
        scan_duration_ms:coverage.scan_duration_ms,configured_poll_ms:coverage.configured_poll_ms,
        scan_overrun_ms:coverage.scan_overrun_ms,phase_timings_ms:coverage.phase_timings_ms,
        expected_total:coverage.expected_total,received_total:coverage.received_total,
        missing_ticker_total:coverage.missing_ticker_total,eligible_total:coverage.eligible_total,
        fast_scanned_total:coverage.fast_scanned_total,micro_scanned_total:coverage.micro_scanned_total,
        deep_scanned_total:coverage.deep_scanned_total,
        deep_eligible_total:coverage.deep_eligible_total,
        deep_scanned_unique_total:coverage.deep_scanned_unique_total,
        deep_unscanned_eligible_total:coverage.deep_unscanned_eligible_total,
        deep_market_coverage_ratio:coverage.deep_market_coverage_ratio,
        deep_scan_cycles_remaining_estimate:coverage.deep_scan_cycles_remaining_estimate,
        failed_total:coverage.failed_total,
        coverage_ratio:coverage.coverage_ratio,deep_coverage_ratio:coverage.deep_coverage_ratio,
        micro_five_minute_cache_hits_total:coverage.micro_five_minute_cache_hits_total,
        micro_five_minute_cache_fallbacks_total:coverage.micro_five_minute_cache_fallbacks_total,
        micro_effective_concurrency:coverage.micro_effective_concurrency,
        micro_concurrency_inputs:coverage.micro_concurrency_inputs,
        micro_burst_priority_slots_configured:coverage.micro_burst_priority_slots_configured,
        micro_burst_priority_mode:coverage.micro_burst_priority_mode,
        deep_effective_concurrency:coverage.deep_effective_concurrency,
        deep_timeframe_cache_hits_total:coverage.deep_timeframe_cache_hits_total,
        deep_timeframe_cache_misses_total:coverage.deep_timeframe_cache_misses_total,
        deep_timeframe_cache_entries:coverage.deep_timeframe_cache_entries,
        cache_cleanup:cacheCleanupSummary,
        radar8_local_5m_cache_entries:this.microFiveMinuteWindowCache.size,
        runtime_memory_bytes:runtimeMemoryBytes,
        paper_trading:true,real_order_execution:false
      }));
      if(typeof this.store.appendScanJourneyCycle==='function'&&journey.cycle_id){
        try{
          const completedAt=this.clock();
          let outcomeState={records:[]};
          try{outcomeState=await awaitCycleStep(this.store.getPreExpansionOutcomes(),'JOURNEY_OUTCOME_READ');}catch(e){noteOptionalCycleError(e,'journey-outcome-read');}
          const outcomeRecords=Array.isArray(outcomeState?.records)?outcomeState.records:[];
          if(typeof this.store.refreshScanJourneyOutcomes==='function'){
            try{
              // Bound post-scan archive work: a 24-cycle refresh reads/decompresses thousands of rows synchronously.
              // Six-cycle batches catch up over successive scans without stalling live micro/deep scheduling.
              const refreshed=await awaitCycleStep(this.store.refreshScanJourneyOutcomes(outcomeRecords,{limit:6,now:completedAt}),'JOURNEY_OUTCOME_REFRESH');
              if(refreshed.updated_cycles>0||refreshed.corrupt_files>0||refreshed.missing_files>0)
                this.logger.info?.('[RADARX_SCAN_JOURNEY_OUTCOME_REFRESH] '+JSON.stringify(refreshed));
            }catch(e){this.noteError(e,'journey-outcome-refresh');}
          }
          for(const candidate of ok){
            const stage=String(candidate.pre_expansion_stage||candidate.decision_band||'');
            const entry=journeyEntries.get(candidate.symbol);
            if(!entry)continue;
            const signalId='RADAR8:'+candidate.symbol+':'+now+':'+stage;
            const outcome=outcomeRecords.find(x=>x?.signal_id===signalId&&x?.radar==='RADAR_8');
            if(!outcome)continue;
            entry.outcome_signal_id=signalId;
            entry.outcomes=scanJourneyOutcomesFromRecord(outcome);
          }
          const deepThisCycle=new Set(scanned.filter(x=>x&&!x.failed).map(x=>String(x.symbol||'').toUpperCase()));
          const pending=buildDirectionalDeepPendingQueue({
            eligible,deepThisCycle,lastDeepAtBySymbol:this.lastDeepAtBySymbol,
            firstEligibleAtBySymbol:this.firstEligibleAtBySymbol,priorDeepCycles,
            fastScanAt,completedAt,cycle
          });
          const oldestNever=pending.filter(x=>x.never_deep_scanned).sort((a,b)=>a.wait_from-b.wait_from||a.symbol.localeCompare(b.symbol))[0]||null;
          const oldestPending=pending[0]||null;
          const coins=[...journeyEntries.values()].map(entry=>{
            const deepCandles=journeyDeepCandlesBySymbol.get(entry.symbol);
            if(deepCandles)for(const tf of ['1m','5m','15m','1h','4h'])entry.candles_used[tf]=deepCandles[tf]??INCOMPLETE;
            const micro=journeyMicroBySymbol.get(entry.symbol);
            if(micro&&!micro.failed){
              entry.micro_fingerprint=normalizeMissing(micro.micro_fingerprint||INCOMPLETE);
              entry.micro_source=micro.source||INCOMPLETE;
            }
            const deep=journeyDeepBySymbol.get(entry.symbol);
            if(deep?.failed){entry.deep_scan_status='FAILED';entry.rejection_reason=deep.error||entry.rejection_reason;}
            if(entry.eligible){
              entry.first_eligible_at=this.firstEligibleAtBySymbol.get(entry.symbol)||entry.eligibility_at;
              entry.last_deep_scan_at=this.lastDeepAtBySymbol.get(entry.symbol)||INCOMPLETE;
              entry.last_deep_scan_cycle=priorDeepCycles.get(entry.symbol)??INCOMPLETE;
            }
            entry.scan_cycle_number=cycle;
            entry.price_at_fast_scan=entry.ticker?.price??INCOMPLETE;
            entry.price_at_deep_scan=deepCandles?.['1m']?.length?deepCandles['1m'].at(-1).close:INCOMPLETE;
            entry.radar_scores=normalizeMissing(entry.radar_scores);
            entry.analyst_scores=INCOMPLETE;
            entry.analyst_scores_reason='MULTI_ANALYST_NOT_RUN_FOR_EVERY_RADAR8_SYMBOL';
            if(!entry.eligible&&entry.rejection_reason===INCOMPLETE)entry.rejection_reason='NOT_ELIGIBLE';
            return entry;
          });
          const outcomeSummary=summarizeScanJourneyOutcomes(coins);
          const quietBaseFingerprintSummary=summarizeQuietBasePreExpansion(scanned);
          const counters={
            quiet_base_pre_expansion:quietBaseFingerprintSummary,
            expected_total:expected.length,received_total:receivedSymbols.length,
            missing_ticker_total:Math.max(0,expected.length-receivedSymbols.length),
            eligible_total:eligible.length,fast_scanned_total:eligible.length,
            micro_selected_total:selected.length,
            market_wide_light_scan:marketWideLightResult?{
              ...marketWideLightResult.summary,
              candidate_to_micro_total:selected.filter(x=>lightEligibleCandidateSet.has(selectionSymbol(x))).length,
              candidate_to_deep_total:deepTargets.filter(x=>lightEligibleCandidateSet.has(selectionSymbol(x))).length,
              micro_pre_expansion_total:microScanned.filter(x=>x?.micro_fingerprint?.quiet_base_pre_expansion?.classification==='PRE_EXPANSION').length,
              deep_pre_expansion_total:deepTargets.filter(x=>x?.micro_fingerprint?.quiet_base_pre_expansion?.classification==='PRE_EXPANSION').length,
              websocket_cache:this.marketWideKlineCache?.health?.()||null,
              binance_rest_calls_added_by_light_scan:0
            }:{status:'UNAVAILABLE',binance_rest_calls_added_by_light_scan:0},
            micro_attempted_total:coins.filter(x=>x.micro_scan_completed_at!==INCOMPLETE).length,
            micro_success_total:microScanned.filter(x=>x&&!x.failed).length,
            deep_selected_total:deepTargets.length,
            low_liquidity_burst_candidate_total:underfloorBurstCandidates.length,
            low_liquidity_burst_micro_selected_total:selected.filter(x=>x._low_liquidity_burst_bypass===true).length,
            low_liquidity_burst_deep_selected_total:deepTargets.filter(x=>x.row?._low_liquidity_burst_bypass===true).length,
            deep_attempted_total:coins.filter(x=>x.deep_scan_started_at!==INCOMPLETE).length,
            deep_completed_total:deepThisCycle.size,
            deep_failed_total:deepTargets.length-deepThisCycle.size,
            micro_quiet_share:selected.filter(x=>x._selection_lane==='quiet'||x._selection_lane==='fill_quiet').length,
            micro_rotation_share:selected.filter(x=>x._selection_lane==='rotation'||x._selection_lane==='fill_rotation').length,
            micro_exceptional_share:selected.filter(x=>x._selection_lane==='exceptional').length,
            deep_quiet_share:deepTargets.filter(x=>x._selection_lane==='quiet'||x._selection_lane==='fill_quiet').length,
            deep_rotation_share:deepTargets.filter(x=>x._selection_lane==='rotation'||x._selection_lane==='fill_rotation').length,
            deep_exceptional_share:deepTargets.filter(x=>x._selection_lane==='exceptional').length,
            eligible_never_deep_scanned_total:pending.filter(x=>x.never_deep_scanned).length,
            oldest_never_deep_scanned_symbol:oldestNever?.symbol||INCOMPLETE,
            oldest_never_deep_scanned_wait_ms:oldestNever?.wait_ms??INCOMPLETE,
            oldest_pending_symbol:oldestPending?.symbol||INCOMPLETE,
            oldest_pending_wait_ms:oldestPending?.wait_ms??INCOMPLETE,
            oldest_pending_wait_cycles:oldestPending?.wait_cycles??INCOMPLETE,
            outcomes_tracked_total:outcomeSummary.tracked_total,
            outcomes_untracked_total:outcomeSummary.untracked_total,
            outcomes_by_horizon:outcomeSummary.by_horizon
          };
          const record={
            schema_version:SCAN_JOURNEY_SCHEMA,cycle_id:journey.cycle_id,cycle_number:cycle,
            radar:'RADAR_8',quote:q,status:'COMPLETE',started_at:scanStartedAt,completed_at:completedAt,
            scan_duration_ms:Math.max(0,completedAt-scanStartedAt),source:tickerSource||INCOMPLETE,
            data_policy:{closed_candles_only:true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'},
            counters,phase_timings_ms:normalizeMissing(phaseTimings),coins
          };
          const archive=await awaitCycleStep(this.store.appendScanJourneyCycle(record),'JOURNEY_ARCHIVE_COMPLETE');
          this.lastJourneyArchive=archive;this.lastJourneyError=null;
          this.logger.info?.('[RADARX_SCAN_JOURNEY_ARCHIVE] '+JSON.stringify({
            cycle_id:record.cycle_id,cycle_sequence:archive.cycle_sequence,status:'COMPLETE',
            coin_rows:archive.cycle_coin_rows,retained_cycles:archive.retained_cycles,
            retained_coin_rows:archive.retained_coin_rows,compressed_bytes:archive.compressed_bytes,
            pruned_cycle_count:archive.pruned_cycle_count,counters
          }));
        }catch(archiveError){
          noteOptionalCycleError(archiveError,'journey-archive');
          this.lastJourneyError=String(archiveError?.message??archiveError);
          this.noteError(archiveError,'journey-archive');
        }
      }
      this.lastScanCompletedAtMs=this.clock();
      this.lastScanDurationMs=Math.max(0,this.lastScanCompletedAtMs-scanStartedAt);
      return true;
    }catch(e){
      if(e?.code==='RADAR8_SCAN_CANCELLED'||cycleGeneration!==this.scanGeneration||!this.running)return false;
      this.lastError=String(e?.message??e);this.lastScanAtMs=scanStartedAt;
      this.logger.error?.('[RADARX_SCAN_JOURNEY_CYCLE_FAILED] '+JSON.stringify({
        cycle_id:journey.cycle_id||INCOMPLETE,stage:journey.status||'RUNNING',
        error:this.lastError,expected_total:journey.expected_symbols.length||this.universe.length,
        received_total:journey.received_symbols.length||0,eligible_total:journey.eligible_symbols.length||0,
        micro_rows:journeyMicroBySymbol.size,deep_rows:journeyDeepBySymbol.size
      }));
      if(journey.cycle_id&&typeof this.store.appendScanJourneyCycle==='function'){
        try{
          const failedAt=this.clock();
          for(const symbol of this.universe)if(!journeyEntries.has(symbol))journeyEntries.set(symbol,makeJourneyEntry(symbol));
          const coins=[...journeyEntries.values()].map(entry=>({...entry,
            rejection_reason:entry.rejection_reason===INCOMPLETE?'SCAN_CYCLE_FAILED_BEFORE_STAGE':entry.rejection_reason,
            outcomes:entry.outcomes||incompleteHorizons('SCAN_CYCLE_FAILED')
          }));
          const failedRecord={
            schema_version:SCAN_JOURNEY_SCHEMA,cycle_id:journey.cycle_id,cycle_number:journey.cycle_number||this.scans+1,
            radar:'RADAR_8',quote:journey.quote,status:'FAILED',error:this.lastError,
            started_at:scanStartedAt,completed_at:failedAt,source:journey.raw_ticker_source||INCOMPLETE,
            data_policy:{closed_candles_only:true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'},
            counters:{expected_total:journey.expected_symbols.length||this.universe.length,received_total:journey.received_symbols.length||0,
              eligible_total:journey.eligible_symbols.length||0,micro_selected_total:journeyMicroBySymbol.size,deep_attempted_total:journeyDeepBySymbol.size,
              failed_stage:'SCAN_CYCLE_FAILED',error:this.lastError},
            coins
          };
          const archive=await awaitCycleStep(this.store.appendScanJourneyCycle(failedRecord),'JOURNEY_ARCHIVE_FAILED');
          this.scans=Math.max(this.scans,Number(archive.cycle_sequence)||0);
          this.lastJourneyArchive=archive;this.lastJourneyError=null;
          this.logger.info?.('[RADARX_SCAN_JOURNEY_ARCHIVE] '+JSON.stringify({cycle_id:failedRecord.cycle_id,cycle_sequence:archive.cycle_sequence,status:'FAILED',error:this.lastError,coin_rows:archive.cycle_coin_rows,retained_cycles:archive.retained_cycles,retained_coin_rows:archive.retained_coin_rows}));
        }catch(archiveError){
          this.lastJourneyError=String(archiveError?.message??archiveError);
          this.logger.warn?.('EARLY_EXPANSION_RADAR_journey-archive',this.lastJourneyError);
        }
      }
      this.lastResult={...emptyEarlyExpansionSnapshot(this.config,quote,this.lastError),schema_version:'RADAR8_V2',as_of:new Date(scanStartedAt).toISOString()};
      return false;
    }finally{
      // Restore the shared REST client context only when this is still the
      // generation that owns it; stop/restart cannot let an old cycle overwrite
      // a newer cycle's abort signal or deadline.
      if(this.rest.requestAbortSignal===cycleAbortController.signal){
        this.rest.requestAbortSignal=previousRestAbortSignal??null;
        this.rest.requestDeadlineAtMs=previousRestDeadlineAtMs??null;
      }
      // Release the cycle latch before scheduling archive writes. A slow queued
      // durable-store append must never prevent future background scan cycles.
      if(cycleGeneration===this.scanGeneration){this.busy=false;this.busySinceAtMs=null;}
      if(this.activeCycleCancel===cancelCycle)this.activeCycleCancel=null;
      try{
        const flushing=this.scheduler.flush();
        Promise.resolve(flushing).catch(error=>this.noteError(error,'scheduler-flush'));
      }catch(error){this.noteError(error,'scheduler-flush');}
    }
  }
  snapshot(limit=100,quote=this.config.quote){
    const q=this.normalizeQuote(quote);
    const base=this.lastResult||emptyEarlyExpansionSnapshot(this.config,q);
    return {
      ...base,
      schema_version:'RADAR8_V2',
      quote:q,
      universe:{...emptyEarlyExpansionUniverse(this.config,q),...(base.universe||{}),quote:q},
      candidates:(this.latestCandidates||base.candidates||[]).slice(0,Math.max(1,Math.min(100,Number(limit)||100)))
    };
  }
  health(){
    const now=this.clock();
    return {
      running:this.running,busy:this.busy,radar:'EARLY_EXPANSION_RADAR',radar_name:'Radar 8 — البرق',
      universe_total:this.universe.length,universe_refreshed_at:this.universeAt||null,
      last_scan_at:this.lastScanAtMs,last_scan_completed_at:this.lastScanCompletedAtMs,last_scan_duration_ms:this.lastScanDurationMs,
      busy_since_at:this.busySinceAtMs,scans:this.scans,alerts_emitted:this.alertCount,last_error:this.lastError,
      fast_scanned_total:this.fastScannedTotal,failed_total:this.failedTotal,failed_symbols:this.failedSymbols,fast_shock_pending_total:[...this.fastShockPendingUntil.values()].filter(until=>Number(until)>now).length,micro_scanned_total:Number(this.lastCoverage?.micro_scanned_total||0),micro_scan_candidates:Number(this.lastCoverage?.micro_scan_candidates||0),rotation_cycle:Number(this.lastCoverage?.rotation_cycle||0),
      coverage:this.lastCoverage,
      pre_expansion_outcome_recorder:this.preExpansionOutcomeRecorder?.health?.()||null,
      poll_ms:this.config.pollMs,micro_scan_candidates:this.config.microScanCandidates,micro_concurrency:this.config.microConcurrency,rotation_reserve:this.config.rotationReserve,quiet_reserve:this.config.quietReserve,deep_candidates:this.config.deepCandidates,deep_concurrency:this.config.deepConcurrency,
      closed_candles_only:true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',
      algorithms:['ALL eligible Spot USDT ticker fast scan','Rotating 1m/5m micro-fingerprint','Price acceleration','Volume/RVOL acceleration','Trade-count acceleration','ATR/Bollinger compression-release','VWAP/EMA','ADX/MACD/RSI/OBV','Higher lows','Resistance pressure','BTC relative strength','Taker-flow divergence','Absorption/reversal fingerprint','Bid/ask imbalance','Spread/depth quality'],
      source:'Binance Public REST with endpoint rotation/fallback',
      universe_scope:'ALL_ELIGIBLE_SPOT_USDT',
      eligibility_filter:{min_quote_volume_24h:this.config.minQuoteVolume24h},
      historical_orderbook:'UNAVAILABLE',version:'RADAR8_V2_MISSED_MOVER_ENGINE',alert_policy:'MICRO_FINGERPRINT + DEEP_CONFIRMATION + ANTI_CHASE'
    };
  }
}
