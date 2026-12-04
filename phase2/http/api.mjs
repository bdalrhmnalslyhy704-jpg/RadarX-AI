import http from 'node:http';
import {stat as statFile} from 'node:fs/promises';
import {verifySessionToken} from '../core/auth.mjs';
import {defaultSettings} from '../core/signal-service.mjs';
import {DurableStore} from '../core/store.mjs';
import {MarketUniverseScanner,PRE_MOVE_HOSTED_MAX_DEEP_SCAN_PER_CYCLE,PRE_MOVE_MAX_DEEP_SCAN_PER_CYCLE,PRE_MOVE_MAX_CONCURRENT_DEEP_SCANS,PRE_MOVE_TICKER_ACTIVITY_WATCH_CONTRACT} from '../market/universe-scanner.mjs';
import {RestClient,getBinanceRegionRestriction} from '../market/binance-rest.mjs';
import {RADAR_NAMES,RADAR_PROFILES,formatRadarTime12h,decorateRadarAlert} from '../core/radar-alert-meta.mjs';
import {SymbolDeepAnalyzer,normalizeDeepScanSymbol} from '../core/symbol-deep-analyzer.mjs';
import {buildKingVerdict,rankKingMarket} from '../core/king-intelligence.mjs';
import {MULTI_ANALYST_NAMES,MultiAnalystEngine} from '../core/multi-analyst-engine.mjs';
import {radarTelemetry,renderRadarTelemetryDashboard} from '../core/radar-telemetry.mjs';
import {buildRadarReadinessAudit} from '../core/radar-readiness-audit.mjs';
import {RADAR_OUTCOME_ARCHIVES,buildRadarSignalOutcomeReport,emptyRadarSignalOutcomeState} from '../core/radar-signal-outcomes.mjs';
import {buildRadarMissedMoverAuditReport} from '../core/radar-missed-mover-audit.mjs';
import {buildEarlyMoverCaseStudy} from '../core/missed-mover-case-study.mjs';
import {buildPreMoveBackgroundScanSummary} from '../core/pre-move-background-summary.mjs';
import {buildPreMoveNotificationDeliveryState} from '../core/pre-move-background-summary.mjs';
import {resolveFastPublicSpotRestUrls} from '../config.mjs';

function send(res,status,body,extra={}){
  const data=JSON.stringify(body);
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff',...extra});
  res.end(data);
}
async function body(req,max){
  let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>max){throw new Error('BODY_TOO_LARGE');}}
  try{return raw?JSON.parse(raw):{};}catch{throw new Error('INVALID_JSON');}
}
function validSettings(x,allowedSymbols){
  const out={...defaultSettings(),...x};
  out.enabled=Boolean(out.enabled);
  if(!Array.isArray(out.symbols)||!out.symbols.length)throw new Error('INVALID_SYMBOLS');
  if(!Array.isArray(out.timeframes)||!out.timeframes.length||out.timeframes.some(x=>!['15m','1h','4h'].includes(x)))throw new Error('INVALID_TIMEFRAMES');
  if(!Array.isArray(out.signalTypes)||!out.signalTypes.length||out.signalTypes.some(x=>!['ENTRY_CANDIDATE','CONFIRMED'].includes(x)))throw new Error('INVALID_SIGNAL_TYPES');
  out.symbols=out.symbols.map(x=>String(x).toUpperCase()).filter(x=>/^[A-Z0-9]{5,20}$/.test(x));
  if(Array.isArray(allowedSymbols)&&out.symbols.some(x=>!allowedSymbols.includes(x)))throw new Error('SYMBOL_NOT_MONITORED');
  out.minDataQuality=Math.max(0,Math.min(100,Number(out.minDataQuality)));
  out.minLiquidityQuality=Math.max(0,Math.min(100,Number(out.minLiquidityQuality)));
  if(!Number.isFinite(out.minDataQuality)||!Number.isFinite(out.minLiquidityQuality))throw new Error('INVALID_QUALITY_THRESHOLDS');
  return {enabled:out.enabled,symbols:[...new Set(out.symbols)],timeframes:[...new Set(out.timeframes)],
    minDataQuality:out.minDataQuality,minLiquidityQuality:out.minLiquidityQuality,signalTypes:[...new Set(out.signalTypes)]};
}

const PUBLIC_SIGNAL_SYMBOL_RE=/^[A-Z0-9]{5,20}$/;
const DEFAULT_SIGNAL_FRESHNESS_MS=30*60*1000;

function finiteOrNull(value){const n=Number(value);return Number.isFinite(n)?n:null;}
function publicSource(value){return String(value||'').toUpperCase()==='BINANCE_PUBLIC_WS'?'Binance Public WebSocket':'Binance Public REST';}
function strategyById(strategies,id){
  if(Array.isArray(strategies))return strategies.find(x=>String(x?.strategy||x?.id||'').toUpperCase()===id)||null;
  const key=({MTF_TREND:'trend',CONFIRMED_BREAKOUT:'breakout',MEAN_REVERSION:'meanReversion'})[id];
  return key&&strategies&&typeof strategies==='object'?strategies[key]||null:null;
}
function signalScore(strategy,key){return finiteOrNull(strategy?.score?.[key]);}
function emptyPublicSignal(symbol,{source='Binance Public REST',stale=false,gaps=false,future=false,dataValid=false,lastError=null}={}){
  return {
    price:{reference:null,entry:null,stop_loss:null,tp1:null,tp2:null,tp3:null},
    scores:{trend_score:null,breakout_score:null,mean_reversion_score:null,data_quality:null,liquidity_quality:null,confidence_score:'UNKNOWN'},
    risk_filter:'UNKNOWN',risk_reasons:[],
    data_status:{source,stale,gaps,future_data_detected:future,data_valid:dataValid,last_error:lastError},
    strategies:{trend:null,breakout:null,meanReversion:null},
    reason_codes:[]
  };
}
function publicSignalMeta({live=false,source='Binance Public REST',asOfMs=null,now,maxFreshnessMs}){
  const fetchAgeMs=Number.isFinite(asOfMs)?Math.max(0,now-asOfMs):null;
  return {live,source,as_of:Number.isFinite(asOfMs)?new Date(asOfMs).toISOString():null,fetch_age_ms:fetchAgeMs,
    paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'};
}
function inspectPublicSignal(snapshot,now,maxFreshnessMs,minDataQuality){
  const signal=snapshot?.signal;
  const symbol=String(snapshot?.symbol||signal?.symbol||'').trim().toUpperCase();
  if(!snapshot||!signal||!PUBLIC_SIGNAL_SYMBOL_RE.test(symbol))return{kind:'unavailable',reason:'SNAPSHOT_INVALID'};
  if(String(signal.symbol||'').toUpperCase()!==symbol)return{kind:'unavailable',reason:'SYMBOL_MISMATCH'};
  const asOfMs=finiteOrNull(snapshot.processed_at);
  if(asOfMs===null)return{kind:'unavailable',reason:'SNAPSHOT_TIMESTAMP_MISSING'};
  const ds=signal.data_status&&typeof signal.data_status==='object'?signal.data_status:{};
  const candleCloseMs=finiteOrNull(signal.candle?.close_time);
  const future=Boolean(ds.future_data_detected) ||
    (candleCloseMs!==null && candleCloseMs>now+5000) ||
    asOfMs>now+5000;
  const fetchAgeMs=Math.max(0,now-asOfMs);
  const candleAgeMs=candleCloseMs===null?Infinity:Math.max(0,now-candleCloseMs);
  const stale=Boolean(ds.stale) || fetchAgeMs>maxFreshnessMs || candleAgeMs>maxFreshnessMs;
  const gaps=Boolean(ds.gaps);
  const dq=finiteOrNull(signal.scores?.data_quality);
  const sourceKey=String(ds.source||'').trim().toUpperCase();
  const sourceAllowed=sourceKey==='BINANCE_PUBLIC_REST'||sourceKey==='BINANCE_PUBLIC_WS';
  const source=publicSource(sourceKey);
  const strategies=snapshot.strategies;
  const trend=strategyById(strategies,'MTF_TREND');
  const breakout=strategyById(strategies,'CONFIRMED_BREAKOUT');
  const meanReversion=strategyById(strategies,'MEAN_REVERSION');
  const completeStrategies=Boolean(trend&&breakout&&meanReversion);
  const invalid=future||stale||gaps||!sourceAllowed||dq===null||dq<minDataQuality||!completeStrategies||
    signal.paper_trade?.enabled!==true||signal.paper_trade?.real_order_execution!==false;
  let reason=null;
  if(future)reason='FUTURE_DATA';
  else if(stale)reason='STALE_SNAPSHOT';
  else if(gaps)reason='DATA_GAPS';
  else if(!sourceAllowed)reason='SOURCE_UNAVAILABLE';
  else if(!sourceAllowed)reason='SOURCE_UNAVAILABLE';
  else if(dq===null||dq<minDataQuality)reason='LOW_DATA_QUALITY';
  else if(!completeStrategies)reason='PARTIAL_ANALYSIS';
  else if(signal.paper_trade?.enabled!==true||signal.paper_trade?.real_order_execution!==false)reason='READ_ONLY_POLICY_VIOLATION';
  const dataValid=!future&&!stale&&!gaps&&dq!==null&&dq>=minDataQuality;
  return {kind:invalid?'not_ready':'ok',symbol,signal,trend,breakout,meanReversion,source,asOfMs,fetchAgeMs,stale,gaps,future,dataValid,reason};
}
function buildPublicSignalBody(result,now,maxFreshnessMs){
  const {symbol,signal,trend,breakout,meanReversion,source,asOfMs,fetchAgeMs,stale,gaps,future,dataValid,reason}=result;
  const baseSignal=emptyPublicSignal(symbol,{source,stale,gaps,future,dataValid,lastError:reason});
  baseSignal.price={
    reference:finiteOrNull(signal.price?.reference),entry:finiteOrNull(signal.price?.entry),stop_loss:finiteOrNull(signal.price?.stop_loss),
    tp1:finiteOrNull(signal.price?.tp1),tp2:finiteOrNull(signal.price?.tp2),tp3:finiteOrNull(signal.price?.tp3)
  };
  baseSignal.scores={
    trend_score:signalScore(trend,'trendScore'),
    breakout_score:signalScore(breakout,'breakoutScore'),
    mean_reversion_score:signalScore(meanReversion,'meanReversionScore'),
    data_quality:finiteOrNull(signal.scores?.data_quality),
    liquidity_quality:finiteOrNull(signal.scores?.liquidity_quality),
    confidence_score:'UNKNOWN'
  };
  baseSignal.risk_filter=['PASS','FAIL'].includes(signal.risk_filter)?signal.risk_filter:'UNKNOWN';
  baseSignal.risk_reasons=Array.isArray(signal.risk_reasons)?signal.risk_reasons:[];
  baseSignal.data_status.source=source;
  baseSignal.data_status.stale=stale;
  baseSignal.data_status.gaps=gaps;
  baseSignal.data_status.future_data_detected=future;
  baseSignal.data_status.data_valid=dataValid;
  baseSignal.data_status.last_error=reason;
  baseSignal.strategies={trend:trend||null,breakout:breakout||null,meanReversion:meanReversion||null};
  baseSignal.reason_codes=Array.isArray(signal.reason_codes)?signal.reason_codes:[];
  const live=result.kind==='ok';
  const status=live?'ok':'not_ready';
  return {status,symbol,meta:publicSignalMeta({live,source,asOfMs,now,maxFreshnessMs}),signal:baseSignal,
    paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',
    ...(live?{}:{error:reason||'SIGNAL_NOT_READY'})};
}

function alertSymbolSafe(row){const s=String(row?.symbol||'').trim().toUpperCase();return /^[A-Z0-9]{5,20}$/.test(s)?s:null;}

function subscriptionValid(x){
  if(typeof x?.endpoint!=='string'||!x.endpoint.startsWith('https://'))throw new Error('INVALID_PUSH_ENDPOINT');
  if(typeof x?.keys?.p256dh!=='string'||typeof x?.keys?.auth!=='string')throw new Error('INVALID_PUSH_KEYS');
  return {endpoint:x.endpoint,expirationTime:x.expirationTime??null,keys:{p256dh:x.keys.p256dh,auth:x.keys.auth}};
}

export function assessPreMoveWatchOnlyCandidate(candidate,snapshot,now=Date.now()){
  const tickerWatchContract=PRE_MOVE_TICKER_ACTIVITY_WATCH_CONTRACT;
  const finite=(...values)=>{
    for(const value of values){
      if(value===null||value===undefined||value===''||typeof value==='boolean')continue;
      const n=Number(value);if(Number.isFinite(n))return n;
    }
    return null;
  };
  const symbol=String(candidate?.symbol||'').trim().toUpperCase();
  const p=candidate?.pre_move_context||{};
  const status=candidate?.data_status||{};
  const quality=finite(candidate?.data_quality);
  const liquidity=finite(candidate?.liquidity_quality);
  const score=finite(p?.score);
  const daily=finite(candidate?.price_change_24h);
  const session=finite(p?.session_return_pct);
  const hour=finite(p?.one_hour_return_pct);
  const price=finite(candidate?.last_price,candidate?.price,p?.current_price);
  const quoteVolume=finite(candidate?.quote_volume_24h);
  const closeAt=finite(p?.session_close,p?.closed_candle_close_time,candidate?.detected_candle_close_time);
  const volume=finite(p?.volume_acceleration);
  const trades=finite(p?.trade_acceleration);
  const buy=finite(p?.taker_buy_ratio);
  const buyDelta=finite(p?.taker_buy_acceleration);
  const closeLocation=finite(p?.mean_close_location);
  const relative=finite(p?.relative_strength_vs_market_pct);
  const relativeBtc=finite(p?.relative_strength_vs_btc_pct,relative);
  const squeeze=finite(p?.components?.squeeze);
  const buyingPressure=finite(p?.components?.buying_pressure);
  const structure=finite(p?.components?.structure);
  const qualityOk=quality!==null&&quality>=70&&quality<=100&&liquidity!==null&&liquidity>=60&&liquidity<=100;
  const source=String(snapshot?.source||'').trim();
  const participation=[
    volume!==null&&volume>=1.0,
    trades!==null&&trades>=1.05,
    buy!==null&&buy>=0.54,
    buyDelta!==null&&buyDelta>=0.01,
    closeLocation!==null&&closeLocation>=0.54,
    relative!==null&&relative>=0.5
  ].filter(Boolean).length;
  const risks=Array.isArray(candidate?.risk_flags)?candidate.risk_flags.map(x=>String(x).toUpperCase()):[];
  const tickerActivity=candidate?.ticker_activity&&typeof candidate.ticker_activity==='object'?candidate.ticker_activity:null;
  const tickerActivityScore=finite(tickerActivity?.score);
  const tickerActivityVolumeRatio=finite(tickerActivity?.volume_acceleration_ratio);
  const tickerActivityTradeRatio=finite(tickerActivity?.trade_acceleration_ratio);
  const tickerActivityObservedAt=finite(tickerActivity?.observed_at);
  const tickerActivityBaselineAge=finite(tickerActivity?.baseline_age_ms);
  const tickerActivityFlowChecks=[
    buy!==null&&buy>=0.52,
    buyDelta!==null&&buyDelta>=0.02,
    closeLocation!==null&&closeLocation>=0.52,
    relative!==null&&relative>=0.25
  ].filter(Boolean).length;
  const tickerActivityMonitor=tickerActivityScore!==null&&tickerActivityScore>=tickerWatchContract.watch_activity_score_floor&&
    tickerActivityVolumeRatio!==null&&tickerActivityVolumeRatio>=tickerWatchContract.volume_acceleration_floor&&
    tickerActivityTradeRatio!==null&&tickerActivityTradeRatio>=tickerWatchContract.trade_acceleration_floor&&
    tickerActivityObservedAt!==null&&tickerActivityObservedAt<=Number(now)+5000&&
    Number(now)-tickerActivityObservedAt>=-5000&&Number(now)-tickerActivityObservedAt<=tickerWatchContract.max_activity_age_ms&&
    tickerActivityBaselineAge!==null&&tickerActivityBaselineAge>=0&&tickerActivityBaselineAge<=tickerWatchContract.max_baseline_age_ms&&
    quality!==null&&quality>=85&&liquidity!==null&&liquidity>=75&&
    Number(candidate?.quote_volume_24h)>=750000&&daily!==null&&daily>=-5&&daily<=4.5&&
    session!==null&&session>=-1.25&&session<=4.5&&hour!==null&&hour>=-0.75&&hour<=2.5&&
    score!==null&&score>=tickerWatchContract.min_score&&
    structure!==null&&structure>=tickerWatchContract.min_structure_score&&
    tickerActivityFlowChecks>=tickerWatchContract.min_independent_flow_checks;
  // A separate, explicitly non-entry corridor for exceptional real activity.
  // Allow a narrow neutral/slightly-negative window only when independent closed-candle
  // flow is unusually strong; this catches accumulation before price turns positive.
  // It never bypasses freshness, liquidity, daily anti-chase, or hard-risk gates.
  const highActivityStructurePending=daily!==null&&daily>=-5&&daily<=6&&
    score!==null&&score>=75&&
    volume!==null&&volume>=3&&trades!==null&&trades>=2&&
    // A 55% buyer share is accepted only alongside an exceptional buy-share delta,
    // >3x volume acceleration, >2x trade acceleration, independent evidence,
    // measured liquidity, and a non-actionable structure-pending tier.
    buy!==null&&buy>=0.55&&buyDelta!==null&&buyDelta>=0.05&&
    relative!==null&&relative>=0.5&&
    quality!==null&&quality>=80&&liquidity!==null&&liquidity>=70&&
    structure!==null&&structure>=50&&participation>=4&&
    session!==null&&session>=-0.75&&session<=5&&hour!==null&&hour>=-0.5&&hour<=3.5;
  // Second, still non-entry-only path for pre-move accumulation. It relaxes only the
  // small price-return gate; independent buyer-flow, activity, structure, freshness,
  // data-quality, liquidity, and anti-chase requirements remain explicit and stricter
  // than the ordinary visual WATCH_EARLY lane.
  const earlyFlowMonitor=(session!==null&&(session<0||session>4.5)||
      hour!==null&&(hour<0.15||hour>2.5)||structure!==null&&structure<60)&&
    daily!==null&&daily>=-5&&daily<=4.5&&
    score!==null&&score>=68&&
    session!==null&&session>=-1.25&&session<=4.5&&
    hour!==null&&hour>=-0.75&&hour<=2.5&&
    volume!==null&&volume>=1.4&&trades!==null&&trades>=1.05&&
    buy!==null&&buy>=0.50&&buyDelta!==null&&buyDelta>=0.03&&
    relative!==null&&relative>=0.25&&
    quality!==null&&quality>=85&&liquidity!==null&&liquidity>=70&&
    structure!==null&&structure>=50&&participation>=4;
  const accumulationPrepMonitor=daily!==null&&daily>=-3&&daily<=4.5&&
    score!==null&&score>=66&&session!==null&&session>=0&&session<=3.5&&
    hour!==null&&hour>=-0.35&&hour<=1.5&&
    volume!==null&&volume>=1.5&&trades!==null&&trades>=1.35&&
    buy!==null&&buy>=0.50&&buyDelta!==null&&buyDelta>=0.01&&
    closeLocation!==null&&closeLocation>=0.45&&relative!==null&&relative>=0.75&&
    quality!==null&&quality>=95&&liquidity!==null&&liquidity>=90&&
    structure!==null&&structure>=60&&participation>=4;
  // Narrow monitor-only lane for a compressed, buyer-dominated base before breakout.
  const compressedBuyerChecks=[
    squeeze!==null&&squeeze>=45,
    structure!==null&&structure>=60,
    buyingPressure!==null&&buyingPressure>=90,
    buy!==null&&buy>=0.65,
    buyDelta!==null&&buyDelta>=0.08,
    closeLocation!==null&&closeLocation>=0.55,
    relativeBtc!==null&&relativeBtc>=-0.25
  ].filter(Boolean).length;
  const compressedBuyerAbsorptionMonitor=daily!==null&&daily>=-5&&daily<=5&&
    session!==null&&session>=-1.5&&session<=3.5&&
    hour!==null&&hour>=-0.5&&hour<=2.5&&
    score!==null&&score>=70&&volume!==null&&volume>=0.25&&
    trades!==null&&trades>=0.5&&buy!==null&&buy>=0.65&&buyDelta!==null&&buyDelta>=0.08&&
    closeLocation!==null&&closeLocation>=0.55&&relativeBtc!==null&&relativeBtc>=-0.25&&
    squeeze!==null&&squeeze>=45&&structure!==null&&structure>=60&&
    buyingPressure!==null&&buyingPressure>=90&&compressedBuyerChecks===7&&
    quoteVolume!==null&&quoteVolume>=750000&&quality!==null&&quality>=95&&
    liquidity!==null&&liquidity>=85&&participation>=3;
  const participationSurgeChecks=[
    volume!==null&&volume>=1.25,
    trades!==null&&trades>=1.20,
    buy!==null&&buy>=0.50,
    buyDelta!==null&&buyDelta>=0.05,
    closeLocation!==null&&closeLocation>=0.54,
    structure!==null&&structure>=55,
    buyingPressure!==null&&buyingPressure>=60
  ].filter(Boolean).length;
  // Broader, bounded participation lane: catches NIL-like moves where the 1h
  // return has already crossed the old 2.5% watch ceiling, while keeping a
  // buyer-flow, structure, liquidity and data-quality floor.
  const participationSurgeMonitor=daily!==null&&daily>=-8&&daily<=8&&
    score!==null&&score>=58&&
    session!==null&&session>=-3&&session<=6&&
    hour!==null&&hour>=-2&&hour<=4.5&&
    volume!==null&&volume>=1.25&&trades!==null&&trades>=1.20&&
    buy!==null&&buy>=0.50&&buyDelta!==null&&buyDelta>=0.05&&
    closeLocation!==null&&closeLocation>=0.54&&
    structure!==null&&structure>=55&&buyingPressure!==null&&buyingPressure>=60&&
    quoteVolume!==null&&quoteVolume>=300000&&
    quality!==null&&quality>=85&&liquidity!==null&&liquidity>=65&&
    participationSurgeChecks>=6;
  const strongBuyerChecks=[
    volume!==null&&volume>=0.50,
    trades!==null&&trades>=0.75,
    buy!==null&&buy>=0.60,
    buyDelta!==null&&buyDelta>=0.05,
    closeLocation!==null&&closeLocation>=0.55,
    relativeBtc!==null&&relativeBtc>=-3.5,
    structure!==null&&structure>=55,
    buyingPressure!==null&&buyingPressure>=75
  ].filter(Boolean).length;
  // Distinct buyer-absorption lane catches PUNDIX/SOLV-like bases before the
  // old $750k quote-volume floor is reached. It is WATCH ONLY, never an entry.
  const strongBuyerAbsorptionMonitor=daily!==null&&daily>=-8&&daily<=8&&
    score!==null&&score>=58&&
    session!==null&&session>=-3&&session<=6&&
    hour!==null&&hour>=-2&&hour<=4.5&&
    volume!==null&&volume>=0.50&&trades!==null&&trades>=0.75&&
    buy!==null&&buy>=0.60&&buyDelta!==null&&buyDelta>=0.05&&
    closeLocation!==null&&closeLocation>=0.55&&relativeBtc!==null&&relativeBtc>=-3.5&&
    structure!==null&&structure>=55&&buyingPressure!==null&&buyingPressure>=75&&
    quoteVolume!==null&&quoteVolume>=300000&&
    quality!==null&&quality>=85&&liquidity!==null&&liquidity>=65&&
    strongBuyerChecks>=7;
  // Special high-liquidity lane for a strong coin outperforming a falling market.
  // Relative strength, buyer flow and structure must agree; no low-volume bypass.
  const relativeStrengthBuyerChecks=[
    volume!==null&&volume>=1.25,trades!==null&&trades>=1.15,
    buy!==null&&buy>=0.62,buyDelta!==null&&buyDelta>=0.05,
    closeLocation!==null&&closeLocation>=0.55,
    relative!==null&&relative>=0.25,
    squeeze!==null&&squeeze>=35,structure!==null&&structure>=60,
    buyingPressure!==null&&buyingPressure>=75
  ].filter(Boolean).length;
  const relativeStrengthBuyerAbsorptionMonitor=daily!==null&&daily>=-5&&daily<=5&&
    score!==null&&score>=68&&session!==null&&session>=-3&&session<=3.5&&
    hour!==null&&hour>=-0.5&&hour<=2.5&&
    volume!==null&&volume>=1.25&&trades!==null&&trades>=1.15&&
    buy!==null&&buy>=0.62&&buyDelta!==null&&buyDelta>=0.05&&
    closeLocation!==null&&closeLocation>=0.55&&relative!==null&&relative>=0.25&&
    squeeze!==null&&squeeze>=35&&structure!==null&&structure>=60&&
    buyingPressure!==null&&buyingPressure>=75&&relativeStrengthBuyerChecks>=8&&
    quoteVolume!==null&&quoteVolume>=750000&&quality!==null&&quality>=90&&
    liquidity!==null&&liquidity>=80;
  const watchTier=relativeStrengthBuyerAbsorptionMonitor?'RELATIVE_STRENGTH_BUYER_ABSORPTION_MONITOR':
    tickerActivityMonitor?'TICKER_ACTIVITY_ACCELERATION_MONITOR':
    participationSurgeMonitor?'PARTICIPATION_SURGE_MONITOR':
    strongBuyerAbsorptionMonitor?'STRONG_BUYER_ABSORPTION_MONITOR':
    highActivityStructurePending?'HIGH_ACTIVITY_STRUCTURE_PENDING':
    earlyFlowMonitor?'EARLY_FLOW_MONITOR':
    accumulationPrepMonitor?'ACCUMULATION_PREP_MONITOR':
    compressedBuyerAbsorptionMonitor?'COMPRESSED_BUYER_ABSORPTION_MONITOR':'STANDARD_WATCH_EARLY';
  const lowVolumeWatchOnly=(participationSurgeMonitor||strongBuyerAbsorptionMonitor)&&
    status?.candle_data_valid===true&&status?.volume_gate_pass===false&&
    status?.data_stale!==true&&status?.stale!==true&&status?.future_data_detected!==true&&
    !status?.last_error&&quoteVolume!==null&&quoteVolume>=300000&&quoteVolume<750000;
  const statusDataValid=status?.data_valid===true||lowVolumeWatchOnly;
  const fields={
    symbol,score,session_return_pct:session,one_hour_return_pct:hour,
    volume_acceleration:volume,trade_acceleration:trades,taker_buy_ratio:buy,
    taker_buy_acceleration:buyDelta,mean_close_location:closeLocation,
    relative_strength_vs_market_pct:relative,relative_strength_vs_btc_pct:relativeBtc,
    compression_score:squeeze,buying_pressure_score:buyingPressure,
    compressed_buyer_checks:compressedBuyerChecks,structure_score:structure,
    watch_notification_tier:watchTier,
    data_valid:statusDataValid,low_volume_watch_only:lowVolumeWatchOnly,
    data_stale:status?.data_stale===true||status?.stale===true,
    data_quality:quality,liquidity_quality:liquidity,closed_candle_close_time:closeAt,
    candle_age_ms:closeAt===null?null:Number(now)-closeAt,participation,risks
  };
  const fail=reason=>({eligible:false,reason,...fields});
  if(!/^[A-Z0-9]{5,30}$/.test(symbol))return fail('SYMBOL_INVALID');
  if(snapshot?.meta?.radar!=='PRE_MOVE'||snapshot?.meta?.live!==true||
     snapshot?.meta?.paper_trading!==true||snapshot?.meta?.real_order_execution!==false)
    return fail('SNAPSHOT_POLICY_INVALID');
  if(source!=='Binance Public REST')return fail('MARKET_SOURCE_NOT_PUBLIC_REST');
  if(candidate?.watch_only!==true||candidate?.alert_eligible!==false||
     p?.stage!=='WATCH_EARLY'||p?.watch_only!==true||p?.actionable!==false||
     p?.evidence_complete!==true||p?.closed_candles_only!==true||p?.already_moved===true)
    return fail('NOT_QUALIFIED_WATCH_EARLY_STAGE');
  if(!statusDataValid||status?.data_stale===true||status?.stale===true||
     status?.future_data_detected===true||candidate?.data_stale===true||!qualityOk)
    return fail('DATA_FRESHNESS_QUALITY_OR_LIQUIDITY_GATE');
  if(!Number.isFinite(price)||price<=0||daily===null||Math.abs(daily)>=12)
    return fail('PRICE_OR_DAILY_CHANGE_INVALID');
  if(score===null||score<(relativeStrengthBuyerAbsorptionMonitor?68:
    participationSurgeMonitor||strongBuyerAbsorptionMonitor?58:
    accumulationPrepMonitor?66:compressedBuyerAbsorptionMonitor?70:
    tickerActivityMonitor?62:earlyFlowMonitor?68:highActivityStructurePending?75:68))
    return fail('SCORE_BELOW_WATCH_FLOOR');
  if(session===null||session<(relativeStrengthBuyerAbsorptionMonitor?-3:
      participationSurgeMonitor||strongBuyerAbsorptionMonitor?-3:
      accumulationPrepMonitor?0:compressedBuyerAbsorptionMonitor?-1.5:
      highActivityStructurePending?-0.75:(tickerActivityMonitor||earlyFlowMonitor)?-1.25:0)||
     session>(relativeStrengthBuyerAbsorptionMonitor?3.5:
      participationSurgeMonitor||strongBuyerAbsorptionMonitor?6:
      accumulationPrepMonitor?3.5:compressedBuyerAbsorptionMonitor?3.5:
      highActivityStructurePending?5:(tickerActivityMonitor||earlyFlowMonitor)?4.5:6))
    return fail('SESSION_RETURN_OUT_OF_RANGE');
  if(hour===null||hour<(relativeStrengthBuyerAbsorptionMonitor?-0.5:
      participationSurgeMonitor||strongBuyerAbsorptionMonitor?-2:
      accumulationPrepMonitor?-0.35:compressedBuyerAbsorptionMonitor?-0.5:
      highActivityStructurePending?-0.5:(tickerActivityMonitor||earlyFlowMonitor)?-0.75:0.15)||
     hour>(relativeStrengthBuyerAbsorptionMonitor?2.5:
      participationSurgeMonitor||strongBuyerAbsorptionMonitor?4.5:
      accumulationPrepMonitor?1.5:compressedBuyerAbsorptionMonitor?2.5:
      highActivityStructurePending?3.5:(tickerActivityMonitor||earlyFlowMonitor)?2.5:4.5))
    return fail('ONE_HOUR_RETURN_OUT_OF_RANGE');
  if(structure===null||(structure<(relativeStrengthBuyerAbsorptionMonitor?60:
      participationSurgeMonitor||strongBuyerAbsorptionMonitor?55:
      tickerActivityMonitor?45:highActivityStructurePending?50:earlyFlowMonitor?50:60)))
    return fail('STRUCTURE_SCORE_BELOW_MINIMUM');
  if(closeAt===null||closeAt>Number(now)+5000||Number(now)-closeAt>20*60*1000)
    return fail('CLOSED_CANDLE_STALE_OR_FUTURE');
  if(risks.some(x=>/ALREADY_EXTENDED|EXTENDED_CHASE|HIGH_RISK|STALE|FUTURE_DATA|DATA_GAP|WIDE_SPREAD|FAILED_BREAKOUT|TRAP_RISK|LOW_LIQUIDITY/.test(x)))
    return fail('RISK_FLAG_BLOCK');
  if(participation<(tickerActivityMonitor?2:accumulationPrepMonitor?4:3))return fail('INDEPENDENT_PARTICIPATION_BELOW_3');
  return {eligible:true,reason:null,...fields,values:{symbol,p,price,daily,quality,liquidity,quoteVolume,closeAt,risks,
    data_valid:status?.data_valid===true,low_volume_watch_only:lowVolumeWatchOnly,
    watch_notification_tier:watchTier,
    ticker_activity_watch_evidence:tickerActivityMonitor?{
      score:tickerActivityScore,volume_acceleration_ratio:tickerActivityVolumeRatio,
      trade_acceleration_ratio:tickerActivityTradeRatio,observed_at:tickerActivityObservedAt,
      baseline_age_ms:tickerActivityBaselineAge
    }:null}};
}

export function buildPreMoveWatchOnlyAlert(candidate,snapshot,now=Date.now()){
  const assessment=assessPreMoveWatchOnlyCandidate(candidate,snapshot,now);
  if(!assessment.eligible)return null;
  const {symbol,p,price,daily,quality,liquidity,quoteVolume,closeAt,risks}=assessment.values;
  return {
    id:'PRE_MOVE_WATCH:'+symbol+':'+String(closeAt),
    event:'PRE_MOVE_RADAR_WATCH_ONLY',
    potential_label:'WATCH_EARLY',
    decision_band:'WATCH_EARLY',
    radar:'PRE_MOVE',
    radar_name:'رادار ما قبل الحركة',
    symbol,market:'SPOT',
    asset_class:candidate?.asset_class==='TOKENIZED_SECURITY'||candidate?.tokenized_security===true?'TOKENIZED_SECURITY':'CRYPTO',
    tokenized_security:candidate?.asset_class==='TOKENIZED_SECURITY'||candidate?.tokenized_security===true,
    direction:'UP_BIAS',price,price_change_24h:daily,
    quote_volume_24h:quoteVolume,
    data_quality:quality,liquidity_quality:liquidity,
    source:'Binance Public REST',data_stale:false,
    data_status:{
      data_valid:assessment.values.data_valid,
      candle_data_valid:assessment.values.low_volume_watch_only||assessment.values.data_valid,
      volume_gate_pass:!assessment.values.low_volume_watch_only,
      data_stale:false,stale:false,future_data_detected:false,source:'Binance Public REST',close_time:closeAt
    },
    low_volume_watch_only:assessment.values.low_volume_watch_only===true,
    detected_at:Number(now),detected_candle_close_time:closeAt,closed_candles_only:true,
    pre_move_context:p,
    watch_only:true,entry_eligible:false,
    watch_notification_tier:assessment.values.watch_notification_tier,
    watch_review_reason:assessment.values.watch_notification_tier==='TICKER_ACTIVITY_ACCELERATION_MONITOR'
      ?'FRESH_MARKET_WIDE_VOLUME_AND_TRADE_ACCELERATION_WITH_PRICE_STRUCTURE_PENDING'
      :assessment.values.watch_notification_tier==='PARTICIPATION_SURGE_MONITOR'
        ?'STRONG_VOLUME_TRADE_AND_BUYER_FLOW_WITHIN_EXPANDED_EARLY_WATCH_WINDOW'
        :assessment.values.watch_notification_tier==='STRONG_BUYER_ABSORPTION_MONITOR'
          ?'STRONG_BUYER_ABSORPTION_AND_STRUCTURE_BELOW_STANDARD_VOLUME_FLOOR'
          :assessment.values.watch_notification_tier==='RELATIVE_STRENGTH_BUYER_ABSORPTION_MONITOR'
            ?'BUYER_ABSORPTION_AND_RELATIVE_STRENGTH_DURING_NEGATIVE_MARKET_SESSION'
          :assessment.values.watch_notification_tier==='HIGH_ACTIVITY_STRUCTURE_PENDING'
        ?'STRONG_VOLUME_AND_TRADE_ACCELERATION_WITH_PRICE_STRUCTURE_PENDING'
        :assessment.values.watch_notification_tier==='EARLY_FLOW_MONITOR'
          ?'BUY_FLOW_AND_ACTIVITY_BEFORE_PRICE_CONFIRMATION'
          :assessment.values.watch_notification_tier==='ACCUMULATION_PREP_MONITOR'
            ?'HIGH_QUALITY_VOLUME_TRADE_AND_RELATIVE_STRENGTH_PREP_WITHOUT_ENTRY_CONFIRMATION'
            :assessment.values.watch_notification_tier==='COMPRESSED_BUYER_ABSORPTION_MONITOR'
              ?'COMPRESSED_BASE_WITH_STRONG_BUYER_ABSORPTION_BEFORE_BREAKOUT'
              :'CONFLUENCE_BASED_EARLY_WATCH',
    ticker_activity_watch_evidence:assessment.values.ticker_activity_watch_evidence,
    reason_codes:[
      ...(assessment.values.watch_notification_tier==='TICKER_ACTIVITY_ACCELERATION_MONITOR'
        ?['TICKER_ACTIVITY_ACCELERATION_MONITOR','MARKET_WIDE_VOLUME_AND_TRADE_ACCELERATION']:[]),
      ...(assessment.values.watch_notification_tier==='PARTICIPATION_SURGE_MONITOR'
        ?['PARTICIPATION_SURGE_MONITOR','BUYER_FLOW_CONFIRMED_EARLY_ACTIVITY']:[]),
      ...(assessment.values.watch_notification_tier==='STRONG_BUYER_ABSORPTION_MONITOR'
        ?['STRONG_BUYER_ABSORPTION_MONITOR','LOW_VOLUME_WATCH_ONLY']:[]),
      ...(assessment.values.watch_notification_tier==='RELATIVE_STRENGTH_BUYER_ABSORPTION_MONITOR'
        ?['RELATIVE_STRENGTH_BUYER_ABSORPTION_MONITOR','BUYER_ABSORPTION_DURING_NEGATIVE_MARKET_SESSION']:[]),
      ...(assessment.values.watch_notification_tier==='HIGH_ACTIVITY_STRUCTURE_PENDING'
        ?['HIGH_ACTIVITY_STRUCTURE_PENDING']:[]),
      ...(assessment.values.watch_notification_tier==='EARLY_FLOW_MONITOR'
        ?['EARLY_FLOW_MONITOR','BUY_FLOW_BEFORE_PRICE_CONFIRMATION']:[]),
      ...(assessment.values.watch_notification_tier==='COMPRESSED_BUYER_ABSORPTION_MONITOR'
        ?['COMPRESSED_BUYER_ABSORPTION_MONITOR','BUYER_ABSORPTION_DURING_COMPRESSION']:[]),
      ...(Array.isArray(candidate?.watch_reason_codes)?candidate.watch_reason_codes:
        Array.isArray(p?.reasons)?p.reasons:[])
    ].map(x=>String(x).slice(0,100)).slice(0,12),
    risk_flags:risks,
    paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'
  };
}

export function diagnosePreMoveWatchOnlyCandidates(candidates,snapshot,now=Date.now(),sampleLimit=12){
  const rows=(Array.isArray(candidates)?candidates:[]).map(candidate=>({
    candidate,assessment:assessPreMoveWatchOnlyCandidate(candidate,snapshot,now)
  }));
  const counts={};
  for(const {assessment} of rows){
    if(!assessment.eligible)counts[assessment.reason]=(counts[assessment.reason]||0)+1;
  }
  const samples=rows.map(({assessment})=>({
    symbol:assessment.symbol,eligible:assessment.eligible,reason:assessment.reason,
    score:assessment.score,session_return_pct:assessment.session_return_pct,
    one_hour_return_pct:assessment.one_hour_return_pct,
    volume_acceleration:assessment.volume_acceleration,
    trade_acceleration:assessment.trade_acceleration,
    taker_buy_ratio:assessment.taker_buy_ratio,
    taker_buy_acceleration:assessment.taker_buy_acceleration,
    mean_close_location:assessment.mean_close_location,
    relative_strength_vs_market_pct:assessment.relative_strength_vs_market_pct,
    structure_score:assessment.structure_score,participation:assessment.participation,
    watch_notification_tier:assessment.watch_notification_tier,
    data_valid:assessment.data_valid,data_stale:assessment.data_stale,
    data_quality:assessment.data_quality,liquidity_quality:assessment.liquidity_quality,
    closed_candle_close_time:assessment.closed_candle_close_time,candle_age_ms:assessment.candle_age_ms
  })).sort((a,b)=>(Number(b.score)||0)-(Number(a.score)||0)||String(a.symbol).localeCompare(String(b.symbol)))
    .slice(0,Math.max(0,Math.min(30,Math.trunc(Number(sampleLimit)||12))));
  return {
    evaluated:rows.length,eligible:rows.filter(x=>x.assessment.eligible).length,
    rejected:rows.filter(x=>!x.assessment.eligible).length,
    rejection_counts:counts,samples
  };
}

export function buildPreMoveWatchOnlyAlerts(candidates,snapshot,now=Date.now(),limit=3){
  const cap=Math.max(0,Math.min(10,Math.trunc(Number(limit)||3)));
  if(cap===0||!Array.isArray(candidates))return [];
  const qualified=candidates
    .map(candidate=>buildPreMoveWatchOnlyAlert(candidate,snapshot,now))
    .filter(Boolean)
    .sort((a,b)=>Number(b.pre_move_context?.score||0)-Number(a.pre_move_context?.score||0)||
      Number(a.pre_move_context?.session_return_pct||0)-Number(b.pre_move_context?.session_return_pct||0)||
      String(a.symbol).localeCompare(String(b.symbol)));
  const seenSymbols=new Set(),out=[];
  for(const alert of qualified){
    if(seenSymbols.has(alert.symbol))continue;
    seenSymbols.add(alert.symbol);
    out.push(alert);
    if(out.length>=cap)break;
  }
  return out;
}


/**
 * Re-validate recent Early-Wake near-miss archive rows for the Android local
 * WATCH ONLY fallback. FCM may be disabled on the backend, so validated rows
 * must still reach the native poller without being promoted to entry signals.
 */
export function mergeArchivedEarlyWakeWatchAlerts(scanWatchAlerts,archivedMoveAlerts,snapshot,now=Date.now(),limit=3){
  const cap=Math.max(0,Math.min(10,Math.trunc(Number(limit)||3)));
  if(cap===0)return [];
  const bySymbol=new Map();
  for(const alert of (Array.isArray(scanWatchAlerts)?scanWatchAlerts:[])){
    const symbol=String(alert?.symbol||'').trim().toUpperCase();
    if(!symbol||alert?.event!=='PRE_MOVE_RADAR_WATCH_ONLY'||alert?.watch_only!==true||
       alert?.entry_eligible!==false||alert?.closed_candles_only!==true)continue;
    bySymbol.set(symbol,alert);
  }
  let archivedConsidered=0,archivedAccepted=0;
  for(const row of (Array.isArray(archivedMoveAlerts)?archivedMoveAlerts:[])){
    if(row?.event!=='PRE_MOVE_RADAR_WATCH_ONLY'||row?.watch_only!==true||
       row?.entry_eligible!==false||row?.alert_eligible!==false||
       row?.watch_notification_tier!=='EARLY_FLOW_MONITOR'||row?.market!=='SPOT'||
       row?.real_order_execution===true||row?.paper_trading!==true||
       row?.closed_candles_only!==true||row?.data_stale===true)continue;
    archivedConsidered++;
    const source=String(row?.source||row?.data_status?.source||'').trim();
    if(!/^BINANCE[\s_-]*PUBLIC[\s_-]*(REST|WS)(?:\b|[\s_-])/i.test(source))continue;
    const status=row?.data_status;
    const context=row?.pre_move_context;
    if(!status||status.data_valid!==true||status.data_stale===true||status.stale===true||
       status.future_data_detected===true||!context||context.stage!=='WATCH_EARLY'||
       context.watch_only!==true||context.actionable!==false||
       context.evidence_complete!==true||context.closed_candles_only!==true||
       context.already_moved===true)continue;
    const candidate={
      ...row,
      symbol:String(row.symbol||'').trim().toUpperCase(),
      last_price:row.last_price??row.price,
      alert_eligible:false,
      watch_only:true,
      entry_eligible:false,
      source:'Binance Public REST',
      data_status:{
        ...status,source:'Binance Public REST',data_valid:true,
        data_stale:false,stale:false,future_data_detected:false
      }
    };
    const validated=buildPreMoveWatchOnlyAlert(candidate,{
      ...(snapshot||{}),source:'Binance Public REST',
      meta:{...(snapshot?.meta||{}),radar:'PRE_MOVE',live:true,paper_trading:true,real_order_execution:false}
    },now);
    if(!validated||validated.watch_notification_tier!=='EARLY_FLOW_MONITOR')continue;
    const symbol=validated.symbol;
    if(!bySymbol.has(symbol)){
      bySymbol.set(symbol,{
        ...validated,
        id:String(row.id||validated.id),
        direction:'NONE',
        signal_type:'WATCH_ONLY',
        watch_notification_tier:'EARLY_FLOW_MONITOR',
        watch_only:true,
        entry_eligible:false,
        alert_eligible:false,
        actionable:false,
        closed_candles_only:true,
        data_stale:false,
        source:'Binance Public REST',
        data_status:{
          ...validated.data_status,status:'LIVE_DATA',data_valid:true,data_stale:false,
          stale:false,future_data_detected:false,source:'Binance Public REST',
          close_time:validated.detected_candle_close_time,candle_closed:true
        },
        early_wake_watch_evidence:row.early_wake_watch_evidence||row.watch_evidence||null,
        watch_evidence:row.watch_evidence||row.early_wake_watch_evidence||null,
        reasons:Array.isArray(row.reasons)?row.reasons.slice(0,12):validated.reasons,
        reason_codes:Array.isArray(row.reason_codes)?row.reason_codes.slice(0,30):validated.reason_codes,
        watch_reason_codes:Array.isArray(row.watch_reason_codes)?row.watch_reason_codes.slice(0,30):validated.watch_reason_codes,
        strict_gate_failures:Array.isArray(row.strict_gate_failures)?row.strict_gate_failures.slice(0,30):[],
        notification_gate:{eligible:false,watch_only:true,mode:'PRE_MOVE_WATCH_ONLY'},
        archived_early_wake_observation:true,
        archive_event_time:Number(row.detected_at)||Number(row.processed_at)||null
      });
      archivedAccepted++;
    }
  }
  const merged=[...bySymbol.values()].sort((a,b)=>
    Number(b.archived_early_wake_observation===true)-Number(a.archived_early_wake_observation===true)||
    Number(b.pre_move_context?.score||0)-Number(a.pre_move_context?.score||0)||
    Number(a.pre_move_context?.session_return_pct||0)-Number(b.pre_move_context?.session_return_pct||0)||
    String(a.symbol).localeCompare(String(b.symbol))
  ).slice(0,cap);
  Object.defineProperty(merged,'diagnostics',{value:{
    scan_watch_candidates:Array.isArray(scanWatchAlerts)?scanWatchAlerts.length:0,
    archived_rows_considered:archivedConsidered,
    archived_rows_revalidated:archivedAccepted,
    merged_count:merged.length
  },enumerable:false});
  return merged;
}

export function createApiServer({config,store,monitor,pushProvider,pushManager=null,moveSentinel=null,strongMoveRadar=null,rotationLagRadar=null,liquidityAbsorptionRadar=null,kahirRadar=null,professorRadar=null,doomsdayRadar=null,alMuqawimRadar=null,symbolDeepAnalyzer=null,multiAnalystRadar=null,earlyExpansionRadar=null,coinHunterRadar=null,whaleAccumulationRadar=null,falconEyeRadar=null,marketRadarRest=null,radarSwarm=null,radarSignalOutcomeWorker=null,adaptiveTraderSnapshotProvider=null,adaptiveTraderWorker=null,storageInfo=null,buildInfo=null}= {}){
  const counters=new Map();
  const nativePushTestLastAt=new Map();
  let missedMoverAuditCache={at:0,cycles:0,report:null};
  function recordMultiAnalystApiFailure(error){
    const message=String(error?.message??error??'MULTI_ANALYST_SCAN_FAILED').slice(0,240);
    const stats=multiAnalystRadar?.monitorStats;
    if(stats&&typeof stats==='object'){
      stats.last_scan_successful=false;
      stats.last_error=message;
      stats.last_failed_at=new Date().toISOString();
    }
    return message;
  }
  function multiAnalystMonitoringSnapshot(){
    const stats=multiAnalystRadar?.monitorStats&&typeof multiAnalystRadar.monitorStats==='object'
      ?multiAnalystRadar.monitorStats:{};
    return {
      continuous:true,
      running:multiAnalystRadar?.running===true,
      interval_ms:Math.max(15000,Number(multiAnalystRadar?.config?.continuousIntervalMs)||60000),
      scan_count:Number(stats.scan_count)||0,
      last_scan_at:stats.last_scan_at||null,
      last_scan_successful:stats.last_scan_successful===true,
      last_error:stats.last_error||null,
      last_failed_at:stats.last_failed_at||null,
      next_scan_at:stats.next_scan_at||null,
      active_scan_started_at:stats.active_scan_started_at||null,
      active_request_id:stats.active_request_id||null,
      last_request_id:stats.last_request_id||null,
      last_request_status:stats.last_request_status||null,
      last_request_error:stats.last_request_error||null
    };
  }
  function multiAnalystWarmingBody({quote,requestId,reason='SCAN_IN_PROGRESS'}={}){
    const monitoring=multiAnalystMonitoringSnapshot();
    let reviewQueue={pending_count:0};
    try{if(typeof multiAnalystRadar?.radarReviewQueueSnapshot==='function')reviewQueue=multiAnalystRadar.radarReviewQueueSnapshot();}catch{}
    const startedAt=Date.parse(String(monitoring.active_scan_started_at||''));
    return {
      status:'warming',radar:'MULTI_ANALYST',as_of:new Date().toISOString(),source:'Binance Public REST',
      universe:{quote,eligible_spot_symbols:0,discovery_pool:0,deep_scan_pool:0,scanned:0,returned:0,
        min_quote_volume_24h:Number(multiAnalystRadar?.config?.minQuoteVolume24h)||300000,
        universe_refreshed_at:null,
        universe_refresh_interval_ms:Math.max(60000,Number(multiAnalystRadar?.config?.universeRefreshMs)||1800000),
        surge_lane_candidates:0},
      market_context:{regime:'UNKNOWN',median_24h_change_pct:null,positive_breadth_pct:null},
      summary:{strong_candidates:0,candidates:0,qualified:0,watch:0,rejected:0},
      candidates:[],watchlist:[],
      pipeline:['Broad Discovery','Early-Opportunity Gate','Data Gate','19 Specialist Analysts','Chief Analyst','Sniper Freshness Gate'],
      diagnostics:{duration_ms:Number.isFinite(startedAt)?Math.max(0,Date.now()-startedAt):0,
        deep_concurrency:Math.max(1,Number(multiAnalystRadar?.config?.deepConcurrency)||3),
        deep_klines:Math.max(1,Number(multiAnalystRadar?.config?.deepKlines)||220),
        attempted_analyses:0,successful_analyses:0,gate_rejected:0,failed_analyses:0,scan_errors:[],
        scan_failure_count:monitoring.last_error?1:0,last_scan_error:monitoring.last_error,radar_review_queue:reviewQueue},
      monitoring,
      scan:{requested:reason==='SCAN_STARTED',completed:false,error:reason,last_error:monitoring.last_error,request_id:requestId},
      meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'MULTI_ANALYST',
        analyst_count:20,specialist_count:19,engine_revision:'ELITE_SNIPER_V1',analysis_mode:'WARMING',
        force_refresh_requested:true,request_id:requestId,served_from_cache_while_scan:false,analyst_readiness:'WARMING'}
    };
  }
  function multiAnalystFailureBody({quote,requestId,error}={}){
    const message=String(error||'MULTI_ANALYST_SCAN_FAILED').slice(0,240);
    const base=multiAnalystWarmingBody({quote,requestId,reason:'SCAN_FAILED'});
    let restHealth=null;
    try{restHealth=multiAnalystRadar?.scanner?.rest?.health?.()||null;}catch{}
    return {...base,status:'not_ready',error:message,
      diagnostics:{...base.diagnostics,scan_failure_count:Math.max(1,Number(base.diagnostics.scan_failure_count)||0),
        last_scan_error:message,scan_errors:[{stage:'MULTI_ANALYST_SCAN',error:message}],
        rest_health:restHealth},
      scan:{...base.scan,requested:true,completed:false,error:message,last_error:message},
      meta:{...base.meta,analysis_mode:'SCAN_FAILED',analyst_readiness:'FAILED'}};
  }
  const moveConfig=config.moveRadar||{thresholdPct:1};
  const originList=config.auth.allowedOrigins;
  // Prefer the dedicated REST client, but reuse the same already-initialized market-data
  // client from an active radar if this API is constructed without the optional argument.
  // This keeps the interactive Pre-Move screen from failing simply because one wiring
  // parameter was omitted by an older/alternate startup path.
  const marketRadarRestClient = marketRadarRest || monitor?.rest || earlyExpansionRadar?.rest ||
    moveSentinel?.rest || strongMoveRadar?.rest || rotationLagRadar?.rest ||
    liquidityAbsorptionRadar?.rest || kahirRadar?.rest || professorRadar?.rest ||
    doomsdayRadar?.rest || alMuqawimRadar?.rest || multiAnalystRadar?.rest ||
    coinHunterRadar?.rest || whaleAccumulationRadar?.rest || falconEyeRadar?.rest || null;
  const marketRadar = marketRadarRestClient ? new MarketUniverseScanner({
    rest: marketRadarRestClient,
    config: config.marketRadar ?? {}
  }) : null;
  // Keep Pre-Move independent from the seven-host failover waterfall used by
  // the broader radar pool. Its whole cycle is capped at 45s, and exchangeInfo
  // and 24h ticker discovery are sequential; seven 3.5s host attempts per call
  // can exhaust the cycle before discovery begins. Use two official Spot mirrors,
  // rotating the last successful shared client host to the front. The other
  // Radars keep the complete official mirror list and all market-data gates remain strict.
  const preMoveBaseUrls = Array.isArray(marketRadarRestClient?.baseUrls) &&
    marketRadarRestClient.baseUrls.length>0
    ?resolveFastPublicSpotRestUrls(
      marketRadarRestClient.baseUrls,
      marketRadarRestClient.currentBaseIndex
    )
    :[];
  console.info?.('[PRE_MOVE_REST_FALLBACKS] '+JSON.stringify({
    count:preMoveBaseUrls.length,
    hosts:preMoveBaseUrls.map(value=>{try{return new URL(value).host;}catch{return 'INVALID_URL';}}),
    preferred_from_host_index:Number.isInteger(marketRadarRestClient?.currentBaseIndex)
      ?marketRadarRestClient.currentBaseIndex:null,
    max_sequential_mirrors:2,
    market_data_only:true
  }));
  const preMoveRestClient = marketRadarRestClient && preMoveBaseUrls.length
    ? new RestClient({
        baseUrls: preMoveBaseUrls,
        fetchImpl: marketRadarRestClient.fetchImpl,
        // Keep a slow/unreachable host from pushing the strict 45s Pre-Move
        // scan SLA over budget; the next allowlisted Spot source remains available.
        timeoutMs: Math.min(3500, Number(marketRadarRestClient.timeoutMs) || 3500),
        minIntervalMs: Number(marketRadarRestClient.minIntervalMs) || 100,
        maxRequestsPerMinute: Math.max(1, Number(marketRadarRestClient.maxRequestsPerMinute) || 240),
        requestClass:'PRE_MOVE'
      })
    : marketRadarRestClient;
  // Keep Pre-Move rotation state off the shared dedup.json write queue. The
  // latter also serves high-volume radar/archive persistence and can otherwise
  // hold a bounded market scan open after its REST deadline has fired.
  const preMoveRotationStateStore = store &&
    typeof store.getPreMoveState === 'function' &&
    typeof store.putPreMoveState === 'function'
    ? {
        getDedupKey: key => store.getPreMoveState(key),
        putDedupKey: (key,value) => store.putPreMoveState(key,value)
      }
    : store;
  const preMoveRadarScanner = preMoveRestClient ? new MarketUniverseScanner({
    rest: preMoveRestClient,
    rotationStateStore: preMoveRotationStateStore,
    // The RestClient already fails over the two allowlisted public mirrors.
    // Disable a second whole-discovery sweep so the reserved Pre-Move budget
    // stays bounded to one exchangeInfo + one ticker request with mirror failover.
    config: {...(config.marketRadar ?? {}),retryAttempts:0}
  }) : null;
  const marketRadarResponseCache=new Map();
  const marketRadarRefreshFlights=new Map();
  const marketRadarRefreshRetryAfter=new Map();
  const preMoveRadarResponseCache=new Map();
  const preMoveRadarRefreshFlights=new Map();
  const preMoveRadarRefreshRetryAfter=new Map();
  const preMoveRadarLastError=new Map();
  const preMoveBackgroundIntervalDefaultMs=45000;
  const preMoveBackgroundWorkerState={
    enabled:false,running:false,interval_ms:Math.max(45000,Math.min(600000,
      Math.trunc(Number(config.marketRadar?.preMoveBackgroundIntervalMs)||preMoveBackgroundIntervalDefaultMs))),
    initial_delay_ms:0,
    scan_attempts:0,successful_scans:0,last_started_at:null,last_scan_at:null,last_scan_status:'NOT_STARTED',
    last_duration_ms:null,last_error:null,last_summary:null,
    last_attempt_at:null,last_attempt_status:'NOT_STARTED',last_attempt_duration_ms:null,last_attempt_error:null,
    notification_delivery:{
      results:0,send_calls:0,recipients_attempted:0,notifications_sent:0,
      current_status:'NOT_YET_ATTEMPTED',current_reason:null,last_result_at:null,
      status_counts:{},reason_counts:{},last_results:[]
    }
  };
  let preMoveBackgroundInterval=null,preMoveBackgroundInitialTimer=null,preMoveBackgroundInFlight=false;
  // User-triggered sidecar scans are globally throttled so multiple mobile clients cannot
  // exhaust the shared public-Spot REST budget by repeatedly pressing Scan.
  let lastAdaptiveTraderManualScanAt=0;
  async function notificationTransportSnapshot(){
    let providerStatus={provider:'unknown',enabled:false},rows=[];
    try{providerStatus=pushProvider?.status?.()||providerStatus;}catch{}
    try{const value=await store.getSubscriptions();if(Array.isArray(value))rows=value;}catch{}
    const active=rows.filter(row=>row&&row.disabled!==true);
    const provider=String(providerStatus.provider||'unknown');
    const providerRows=provider==='fcm'
      ?active.filter(row=>row.provider==='fcm')
      :provider==='webpush'
        ?active.filter(row=>(row.provider||'webpush')==='webpush')
        :[];
    let receipts=[];
    try{
      const recent=await store.readRecent?.('notifications',5000);
      if(Array.isArray(recent))receipts=recent;
    }catch{}
    const fcmIds=new Set(active.filter(row=>row.provider==='fcm').map(row=>String(row.id||'')));
    const receivedRows=receipts.filter(row=>row?.event==='FCM_DEVICE_RECEIPT'&&
      row?.provider==='fcm'&&row?.status==='RECEIVED'&&fcmIds.has(String(row?.subscription_id||'')));
    const receiptWindowMs=7*24*60*60*1000;
    const receiptCutoff=Date.now()-receiptWindowMs;
    const recentReceivedRows=receivedRows.filter(row=>{
      const at=Number(row?.server_received_at_ms)||0;
      return at>=receiptCutoff&&at<=Date.now()+5000;
    });
    const receiptDeviceIds=new Set(recentReceivedRows.map(row=>String(row?.subscription_id||''))
      .filter(id=>id&&fcmIds.has(id)));
    const latestReceipt=recentReceivedRows.reduce((latest,row)=>
      Math.max(latest,Number(row?.server_received_at_ms)||0),0);
    const physicalDeviceReceiptCount=receiptDeviceIds.size;
    return {
      provider,enabled:providerStatus.enabled===true,
      active_subscriptions:active.length,
      provider_subscriptions:providerRows.length,
      fcm_devices:active.filter(row=>row.provider==='fcm').length,
      webpush_subscriptions:active.filter(row=>(row.provider||'webpush')==='webpush').length,
      physical_device_receipt_count:physicalDeviceReceiptCount,
      physical_device_receipt_window_ms:receiptWindowMs,
      physical_device_delivery_verified:physicalDeviceReceiptCount>=2,
      last_device_receipt_at:latestReceipt?new Date(latestReceipt).toISOString():null
    };
  }
  function preMoveBackgroundWorkerSnapshot(){
    const state=preMoveBackgroundWorkerState,enabled=state.enabled===true;
    const status=!preMoveRadarScanner?'UNAVAILABLE':
      state.running?'SCANNING':!enabled?'IDLE':state.last_error?'DEGRADED':state.last_scan_at?'RUNNING':'STARTING';
    const scannerConfig=preMoveRadarScanner?.config||{};
    const scannerContract={
      configured_cycle_scan_limit:Math.max(0,Math.trunc(Number(scannerConfig.preMoveCycleScanLimit)||0)),
      hosted_cycle_scan_cap:PRE_MOVE_HOSTED_MAX_DEEP_SCAN_PER_CYCLE,
      public_deep_scan_hard_cap:PRE_MOVE_MAX_DEEP_SCAN_PER_CYCLE,
      max_concurrent_deep_scans:PRE_MOVE_MAX_CONCURRENT_DEEP_SCANS,
      scan_timeout_ms:Math.max(250,Math.min(45000,Math.trunc(Number(scannerConfig.preMoveScanTimeoutMs)||45000))),
      ticker_activity_watch_contract:{...PRE_MOVE_TICKER_ACTIVITY_WATCH_CONTRACT}
    };
    return {status,scanner_ready:Boolean(preMoveRadarScanner),scanner_contract:scannerContract,worker:{
      enabled,running:state.running===true,in_flight:preMoveBackgroundInFlight||preMoveRadarRefreshFlights.has('USDT:50'),
      interval_ms:state.interval_ms,initial_delay_ms:state.initial_delay_ms||0,
      scan_attempts:state.scan_attempts,successful_scans:state.successful_scans,
      last_started_at:state.last_started_at,last_scan_at:state.last_scan_at,last_scan_status:state.last_scan_status,
      last_duration_ms:state.last_duration_ms,last_error:state.last_error,last_summary:state.last_summary,
      last_attempt_at:state.last_attempt_at,last_attempt_status:state.last_attempt_status,
      last_attempt_duration_ms:state.last_attempt_duration_ms,last_attempt_error:state.last_attempt_error,
      notification_delivery:state.notification_delivery
    },paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'};
  }
  async function runPreMoveBackgroundScan(){
    if(!preMoveRadarScanner||preMoveBackgroundInFlight)return null;
    preMoveBackgroundInFlight=true;
    const attemptStartedAt=Date.now();
    preMoveBackgroundWorkerState.scan_attempts+=1;
    preMoveBackgroundWorkerState.last_attempt_at=new Date(attemptStartedAt).toISOString();
    preMoveBackgroundWorkerState.last_attempt_status='CHECKING';
    preMoveBackgroundWorkerState.last_attempt_duration_ms=null;
    preMoveBackgroundWorkerState.last_attempt_error=null;
    try{
      const task=refreshPreMoveRadarSnapshot('USDT:50','USDT',50);
      // A retry-cooldown result means no scan ran. Keep the previous actual scan's
      // status, timestamp, duration and error intact; record this separately as a
      // skipped attempt so health gates never mistake a throttle for a failed scan.
      if(!task){
        preMoveBackgroundWorkerState.last_attempt_status='SKIPPED_COOLDOWN';
        preMoveBackgroundWorkerState.last_attempt_duration_ms=Math.max(0,Date.now()-attemptStartedAt);
        preMoveBackgroundWorkerState.last_attempt_error='PRE_MOVE_SCAN_RETRY_COOLDOWN';
        console.info?.('[PRE_MOVE_BACKGROUND_SCAN_SKIPPED] '+JSON.stringify({
          at:preMoveBackgroundWorkerState.last_attempt_at,
          reason:'PRE_MOVE_SCAN_RETRY_COOLDOWN',
          last_scan_status:preMoveBackgroundWorkerState.last_scan_status,
          last_scan_at:preMoveBackgroundWorkerState.last_scan_at,
          paper_trading:true,real_order_execution:false
        }));
        return null;
      }
      preMoveBackgroundWorkerState.running=true;
      preMoveBackgroundWorkerState.last_started_at=new Date().toISOString();
      preMoveBackgroundWorkerState.last_scan_status='RUNNING';
      preMoveBackgroundWorkerState.last_duration_ms=null;
      preMoveBackgroundWorkerState.last_error=null;
      const startedAt=Date.now();
      const snapshot=await task,universe=snapshot?.universe||{},diagnostics=snapshot?.watch_notification_diagnostics||{};
      const watchAlerts=Array.isArray(snapshot?.watch_notification_candidates)?snapshot.watch_notification_candidates:[];
      const summary=buildPreMoveBackgroundScanSummary({snapshot,watchAlerts,elapsedMs:Date.now()-startedAt});
      preMoveBackgroundWorkerState.successful_scans+=1;
      preMoveBackgroundWorkerState.last_scan_at=new Date().toISOString();
      preMoveBackgroundWorkerState.last_scan_status='READY';
      preMoveBackgroundWorkerState.last_duration_ms=Math.max(0,Date.now()-startedAt);
      preMoveBackgroundWorkerState.last_error=null;preMoveBackgroundWorkerState.last_summary=summary;
      preMoveBackgroundWorkerState.last_attempt_status='READY';
      preMoveBackgroundWorkerState.last_attempt_duration_ms=Math.max(0,Date.now()-attemptStartedAt);
      preMoveBackgroundWorkerState.last_attempt_error=null;
      console.info?.('[PRE_MOVE_BACKGROUND_SCAN_COMPLETE] '+JSON.stringify({
        at:preMoveBackgroundWorkerState.last_scan_at,duration_ms:preMoveBackgroundWorkerState.last_duration_ms,
        ...summary,paper_trading:true,real_order_execution:false
      }));
      return snapshot;
    }catch(error){
      const message=String(error?.message??error??'PRE_MOVE_BACKGROUND_SCAN_FAILED').slice(0,180);
      preMoveBackgroundWorkerState.last_scan_at=new Date().toISOString();preMoveBackgroundWorkerState.last_scan_status='FAILED';
      preMoveBackgroundWorkerState.last_duration_ms=Math.max(0,Date.now()-attemptStartedAt);preMoveBackgroundWorkerState.last_error=message;
      preMoveBackgroundWorkerState.last_attempt_status='FAILED';
      preMoveBackgroundWorkerState.last_attempt_duration_ms=Math.max(0,Date.now()-attemptStartedAt);
      preMoveBackgroundWorkerState.last_attempt_error=message;
      console.warn?.('[PRE_MOVE_BACKGROUND_SCAN_FAILED] '+JSON.stringify({
        at:preMoveBackgroundWorkerState.last_scan_at,error:message,
        duration_ms:preMoveBackgroundWorkerState.last_duration_ms,paper_trading:true,real_order_execution:false
      }));
      return null;
    }finally{preMoveBackgroundWorkerState.running=false;preMoveBackgroundInFlight=false;}
  }
  function startPreMoveWatchWorker({intervalMs,initialDelayMs=config.marketRadar?.preMoveBackgroundInitialDelayMs??10000}={}){
    if(!preMoveRadarScanner)return {status:'UNAVAILABLE',scanner_ready:false,reason:'MARKET_DATA_CLIENT_NOT_INITIALIZED'};
    if(preMoveBackgroundWorkerState.enabled)return preMoveBackgroundWorkerSnapshot();
    const requestedInterval=Number(intervalMs??config.marketRadar?.preMoveBackgroundIntervalMs)||preMoveBackgroundIntervalDefaultMs;
    const safeInterval=Math.max(45000,Math.min(600000,Math.trunc(requestedInterval)));
    // Initial warm-up is independent from the recurring interval. Do not start
    // setInterval before this delay: that would launch an early cycle at 60s and
    // recreate the startup CPU/REST contention the delay is intended to avoid.
    const delay=Math.max(0,Math.min(600000,Math.trunc(Number(initialDelayMs)||0)));
    preMoveBackgroundWorkerState.interval_ms=safeInterval;
    preMoveBackgroundWorkerState.initial_delay_ms=delay;
    preMoveBackgroundWorkerState.enabled=true;preMoveBackgroundWorkerState.last_error=null;
    const scheduleRecurring=()=>{
      if(!preMoveBackgroundWorkerState.enabled||preMoveBackgroundInterval)return;
      preMoveBackgroundInterval=setInterval(()=>{void runPreMoveBackgroundScan();},safeInterval);
      preMoveBackgroundInterval.unref?.();
    };
    const startFirstCycle=()=>{
      preMoveBackgroundInitialTimer=null;
      void runPreMoveBackgroundScan().finally(scheduleRecurring);
    };
    if(delay===0)startFirstCycle();
    else {
      preMoveBackgroundInitialTimer=setTimeout(startFirstCycle,delay);
      preMoveBackgroundInitialTimer.unref?.();
    }
    console.info?.('[PRE_MOVE_BACKGROUND_WORKER_STARTED] '+JSON.stringify({
      interval_ms:safeInterval,initial_delay_ms:delay,quote:'USDT',limit:50,scanner_ready:true,paper_trading:true,real_order_execution:false
    }));
    return preMoveBackgroundWorkerSnapshot();
  }
  function stopPreMoveWatchWorker(){
    if(preMoveBackgroundInterval)clearInterval(preMoveBackgroundInterval);
    if(preMoveBackgroundInitialTimer)clearTimeout(preMoveBackgroundInitialTimer);
    preMoveBackgroundInterval=null;preMoveBackgroundInitialTimer=null;
    preMoveBackgroundWorkerState.enabled=false;preMoveBackgroundWorkerState.running=false;preMoveBackgroundInFlight=false;
    return preMoveBackgroundWorkerSnapshot();
  }
  const preMoveRadarCacheTtlMs=Math.max(10000,Math.min(120000,Number(config.marketRadar?.preMoveResponseCacheTtlMs)||30000));
  const preMoveRadarRetryCooldownMs=Math.max(5000,Math.min(60000,Number(config.marketRadar?.preMoveResponseCacheRetryMs)||15000));
  const marketRadarCacheTtlMs=Math.max(5000,Math.min(120000,Number(config.marketRadar?.responseCacheTtlMs)||30000));
  const marketRadarCacheMaxStaleMs=Math.max(marketRadarCacheTtlMs,Math.min(300000,Number(config.marketRadar?.responseCacheMaxStaleMs)||180000));
  const marketRadarRefreshCooldownMs=Math.max(5000,Math.min(60000,Number(config.marketRadar?.responseCacheRetryMs)||15000));
  const marketRadarMaxTriggerAgeMs=Math.max(60000,Number(config.marketRadar?.maxTriggerAgeMs)||30*60*1000);

  function marketRadarCachedSnapshot(snapshot,mode,ageMs=0){
    const effectiveAge=Math.max(0,Number(ageMs)||0);
    const candidates=(Array.isArray(snapshot?.candidates)?snapshot.candidates:[]).map(candidate=>{
      const sourceStatus=candidate?.data_status&&typeof candidate.data_status==='object'?candidate.data_status:{};
      const originalFetchAge=Number(sourceStatus.fetch_age_ms);
      const fetchAgeMs=Number.isFinite(originalFetchAge)?Math.max(0,originalFetchAge+effectiveAge):null;
      const agedOut=fetchAgeMs!==null&&fetchAgeMs>marketRadarMaxTriggerAgeMs;
      const dataStale=Boolean(sourceStatus.data_stale)||agedOut;
      return {
        ...candidate,
        data_status:{
          ...sourceStatus,
          ...(fetchAgeMs!==null?{fetch_age_ms:fetchAgeMs}:{}),
          data_stale:dataStale,
          data_valid:sourceStatus.data_valid===true&&!dataStale,
          ...(agedOut?{last_error:sourceStatus.last_error||'STALE_SERVER_CACHE'}:{})
        }
      };
    });
    const live=mode!=='STALE_WHILE_REVALIDATING'&&Boolean(snapshot?.meta?.live)&&
      candidates.some(candidate=>candidate?.data_status?.data_valid===true&&candidate?.data_status?.data_stale===false);
    return {
      ...snapshot,
      candidates,
      meta:{
        ...(snapshot?.meta||{}),
        live,
        paper_trading:true,
        real_order_execution:false,
        confidence_score:'UNKNOWN',
        response_cache:{mode,age_ms:effectiveAge,fresh_ttl_ms:marketRadarCacheTtlMs,max_stale_ms:marketRadarCacheMaxStaleMs}
      }
    };
  }

  function refreshMarketRadarSnapshot(key,quote,limit){
    const active=marketRadarRefreshFlights.get(key);
    if(active)return active;
    const retryAfter=Number(marketRadarRefreshRetryAfter.get(key)||0);
    if(retryAfter>Date.now())return null;
    const task=Promise.resolve().then(()=>marketRadar.scan({quote,limit})).then(snapshot=>{
      if(!snapshot||typeof snapshot.as_of!=='string'||!snapshot.universe||!Array.isArray(snapshot.candidates))
        throw new Error('MARKET_RADAR_SNAPSHOT_INVALID');
      if(!marketRadarResponseCache.has(key)&&marketRadarResponseCache.size>=12){
        const oldest=[...marketRadarResponseCache.entries()].sort((a,b)=>a[1].savedAt-b[1].savedAt)[0];
        if(oldest)marketRadarResponseCache.delete(oldest[0]);
      }
      marketRadarResponseCache.set(key,{snapshot,savedAt:Date.now()});
      marketRadarRefreshRetryAfter.delete(key);
      return snapshot;
    }).catch(error=>{
      marketRadarRefreshRetryAfter.set(key,Date.now()+marketRadarRefreshCooldownMs);
      console.warn?.('RADARX_MARKET_RADAR_REFRESH_FAILED '+JSON.stringify({
        quote,limit,error:String(error?.message||error).slice(0,160)
      }));
      throw error;
    }).finally(()=>{
      if(marketRadarRefreshFlights.get(key)===task)marketRadarRefreshFlights.delete(key);
    });
    marketRadarRefreshFlights.set(key,task);
    return task;
  }

  function preMoveRadarPendingBody(quote,limit,key,mode='SCAN_IN_PROGRESS',ageMs=null){
    const failed=mode==='RETRY_COOLDOWN';
    const retryAfterMs=Math.max(0,Number(preMoveRadarRefreshRetryAfter.get(key)||0)-Date.now());
    const lastError=String(preMoveRadarLastError.get(key)||'').slice(0,180);
    return {
      status:failed?'error':'refreshing',
      error:failed?'PRE_MOVE_SCAN_FAILED':'PRE_MOVE_SCAN_IN_PROGRESS',
      ...(failed&&lastError?{reason:lastError}:{}),
      source:'Binance Public REST',
      as_of:new Date().toISOString(),
      session:{timezone:'Asia/Aden',window:'04:00 local → latest closed candle',market_median_return_pct:null,btc_return_pct:null,positive_breadth_pct:null},
      universe:{
        requested:limit,discovered:0,deep_scanned:0,scanned:0,valid_data:0,
        evidence_incomplete_excluded:0,extended_excluded:0,no_setup_excluded:0,
        actionable:0,returned:0,eligible_spot_symbols:0,
        min_quote_volume_24h:Number(config.marketRadar?.minQuoteVolume24h)||750000
      },
      candidates:[],
      watch_candidates:[],
      watch_notification_candidates:[],
      meta:{
        live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'PRE_MOVE',
        response_cache:{mode,age_ms:Number.isFinite(Number(ageMs))?Number(ageMs):null,retry_after_ms:retryAfterMs}
      }
    };
  }

  function refreshPreMoveRadarSnapshot(key,quote,limit){
    const active=preMoveRadarRefreshFlights.get(key);
    if(active)return active;
    const retryAfter=Number(preMoveRadarRefreshRetryAfter.get(key)||0);
    if(retryAfter>Date.now())return null;
    const task=Promise.resolve().then(()=>preMoveRadarScanner.scanPreMove({quote,limit})).then(async snapshot=>{
      if(!snapshot||snapshot.meta?.radar!=='PRE_MOVE'||typeof snapshot.as_of!=='string'||
         !snapshot.session||!snapshot.universe||!Array.isArray(snapshot.candidates))
        throw new Error('PRE_MOVE_RADAR_SNAPSHOT_INVALID');
      if(snapshot.session.timezone!=='Asia/Aden'||snapshot.session.window!=='04:00 local → latest closed candle'||
         ![snapshot.universe.scanned,snapshot.universe.valid_data,snapshot.universe.evidence_incomplete_excluded,
           snapshot.universe.extended_excluded,snapshot.universe.no_setup_excluded].every(Number.isFinite))
        throw new Error('PRE_MOVE_SCANNER_SCHEMA_OUTDATED');
      if(snapshot.meta.live!==true||snapshot.universe.valid_data<1)
        throw new Error('PRE_MOVE_NO_VALID_LIVE_DATA');
      // The same strict watch-only validator feeds FCM and the app's local-polling
      // fallback. The fallback must not promote any row to an actionable entry signal.
      const watchCandidates=Array.isArray(snapshot.watch_candidates)?snapshot.watch_candidates:[];
      const watchEvaluationAt=Date.now();
      const scanWatchAlerts=buildPreMoveWatchOnlyAlerts(watchCandidates,snapshot,watchEvaluationAt,3);
      let archivedMoveAlerts=[];
      if(typeof store?.readMoveAlerts==='function'){
        try{
          archivedMoveAlerts=await store.readMoveAlerts({sinceMs:watchEvaluationAt-20*60*1000,limit:100});
        }catch(error){
          console.warn?.('[PRE_MOVE_ARCHIVED_WATCH_READ_FAILED] '+String(error?.message??error).slice(0,160));
        }
      }
      const watchAlerts=mergeArchivedEarlyWakeWatchAlerts(
        scanWatchAlerts,archivedMoveAlerts,snapshot,watchEvaluationAt,3
      );
      snapshot.watch_notification_candidates=watchAlerts;
      snapshot.watch_notification_diagnostics={
        ...diagnosePreMoveWatchOnlyCandidates(watchCandidates,snapshot,watchEvaluationAt,12),
        archived_early_wake:watchAlerts.diagnostics||{
          scan_watch_candidates:scanWatchAlerts.length,archived_rows_considered:0,
          archived_rows_revalidated:0,merged_count:watchAlerts.length
        },
        evaluated_at:new Date(watchEvaluationAt).toISOString(),
        policy:'STRICT_WATCH_ONLY_NO_ENTRY'
      };
      if(!preMoveRadarResponseCache.has(key)&&preMoveRadarResponseCache.size>=6){
        const oldest=[...preMoveRadarResponseCache.entries()].sort((a,b)=>a[1].savedAt-b[1].savedAt)[0];
        if(oldest)preMoveRadarResponseCache.delete(oldest[0]);
      }
      preMoveRadarResponseCache.set(key,{snapshot,savedAt:Date.now()});
      // Only validated observations enter this separate watch lane. Entry gates stay unchanged.
      if(typeof pushManager?.notifyRadarWatchOnlyAlert==='function'){
        for(const alert of scanWatchAlerts){
          Promise.resolve().then(()=>pushManager.notifyRadarWatchOnlyAlert(alert)).then(result=>{
            const outcome={
              ...result,symbol:String(alert?.symbol||'').toUpperCase(),
              status:String(result?.status||'UNKNOWN'),
              reason:result?.reason||null
            };
            preMoveBackgroundWorkerState.notification_delivery=
              buildPreMoveNotificationDeliveryState(preMoveBackgroundWorkerState.notification_delivery,outcome,Date.now());
            console.info?.('[PRE_MOVE_WATCH_NOTIFICATION_RESULT] '+JSON.stringify({
              symbol:outcome.symbol,status:outcome.status,
              attempted:outcome.attempted===true,sent_count:Number(outcome.sent_count)||0,
              attempted_count:Number(outcome.attempted_count)||0,reason:outcome.reason,
              delivery_totals:preMoveBackgroundWorkerState.notification_delivery,
              watch_only:true,entry_eligible:false
            }));
          }).catch(error=>{
            const message=String(error?.message??error).slice(0,160);
            preMoveBackgroundWorkerState.notification_delivery=
              buildPreMoveNotificationDeliveryState(preMoveBackgroundWorkerState.notification_delivery,{
                symbol:String(alert?.symbol||'').toUpperCase(),status:'DELIVERY_PROMISE_REJECTED',
                attempted:false,sent_count:0,attempted_count:0,reason:'PUSH_RESULT_PROMISE_REJECTED',error:message
              },Date.now());
            console.warn?.('[PRE_MOVE_WATCH_NOTIFICATION_FAILED] '+JSON.stringify({
              symbol:alert.symbol,error:message,
              delivery_totals:preMoveBackgroundWorkerState.notification_delivery,
              watch_only:true,entry_eligible:false
            }));
          });
        }
      }
      preMoveRadarRefreshRetryAfter.delete(key);
      preMoveRadarLastError.delete(key);
      return snapshot;
    }).catch(error=>{
      const message=String(error?.message??error).slice(0,180);
      preMoveRadarRefreshRetryAfter.set(key,Date.now()+preMoveRadarRetryCooldownMs);
      preMoveRadarLastError.set(key,message);
      console.warn?.('[PRE_MOVE_RADAR_SCAN_FAILED] '+JSON.stringify({quote,limit,error:message}));
      throw error;
    }).finally(()=>{
      if(preMoveRadarRefreshFlights.get(key)===task)preMoveRadarRefreshFlights.delete(key);
    });
    preMoveRadarRefreshFlights.set(key,task);
    return task;
  }

  function marketRadarRefreshPendingBody(quote,limit,mode='SCAN_IN_PROGRESS',ageMs=null){
    return {
      error:mode==='RETRY_COOLDOWN'?'MARKET_RADAR_REFRESH_COOLDOWN':'MARKET_RADAR_SCAN_IN_PROGRESS',
      status:'refreshing',
      source:'Binance Public REST',
      as_of:new Date().toISOString(),
      universe:{requested:limit,scanned:0,returned:0,eligible_spot_symbols:0,ticker_rows:0,min_quote_volume_24h:Number(config.marketRadar?.minQuoteVolume24h)||750000},
      candidates:[],
      meta:{
        live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',
        response_cache:{mode,age_ms:Number.isFinite(Number(ageMs))?Number(ageMs):null,retry_after_ms:Math.max(0,Number(marketRadarRefreshRetryAfter.get(quote+':'+limit)||0)-Date.now())}
      }
    };
  }
  const deepSymbolScanner = symbolDeepAnalyzer || (monitor?.rest ? new SymbolDeepAnalyzer({
    rest: monitor.rest,
    config: config.symbolDeepScan ?? {}
  }) : null);
  const radarEntries = Object.freeze({
    EARLY_MOVE_RADAR:{name:RADAR_NAMES.EARLY_MOVE_RADAR,instance:moveSentinel,read:'readMoveAlerts',archive:'moveAlerts'},
    STRONG_MOVE_RADAR:{name:RADAR_NAMES.STRONG_MOVE_RADAR,instance:strongMoveRadar,read:'readStrongMoveAlerts',archive:'strongMoveAlerts'},
    ROTATION_LAG_RADAR:{name:RADAR_NAMES.ROTATION_LAG_RADAR,instance:rotationLagRadar,read:'readRotationAlerts',archive:'rotationAlerts'},
    LIQUIDITY_ABSORPTION_RADAR:{name:RADAR_NAMES.LIQUIDITY_ABSORPTION_RADAR,instance:liquidityAbsorptionRadar,read:'readLiquidityAbsorptionAlerts',archive:'liquidityAbsorptionAlerts'},
    KAHIR_RADAR:{name:RADAR_NAMES.KAHIR_RADAR,instance:kahirRadar,read:'readKahirAlerts',archive:'kahirAlerts'},
    DOOMSDAY_RADAR:{name:RADAR_NAMES.DOOMSDAY_RADAR,instance:doomsdayRadar,read:'readDoomsdayAlerts',archive:'doomsdayAlerts'},
    ALMUQAWIM_RADAR:{name:RADAR_NAMES.ALMUQAWIM_RADAR,instance:alMuqawimRadar,read:'readAlMuqawimAlerts',archive:'alMuqawimAlerts'},
    EARLY_EXPANSION_RADAR:{name:RADAR_NAMES.EARLY_EXPANSION_RADAR,instance:earlyExpansionRadar,read:'readEarlyExpansionAlerts',archive:'earlyExpansionAlerts'},
    ...(coinHunterRadar?{COIN_HUNTER_RADAR:{name:RADAR_NAMES.COIN_HUNTER_RADAR,instance:coinHunterRadar,read:'readCoinHunterAlerts',archive:'coinHunterAlerts'}}:{}),
    ...(whaleAccumulationRadar?{WHALE_ACCUMULATION_RADAR:{name:RADAR_NAMES.WHALE_ACCUMULATION_RADAR,instance:whaleAccumulationRadar,read:'readWhaleAccumulationAlerts',archive:'whaleAccumulationAlerts'}}:{}),
    ...(professorRadar?{PROFESSOR_RADAR:{name:RADAR_NAMES.PROFESSOR_RADAR,instance:professorRadar,read:'readProfessorAlerts',archive:'professorAlerts'}}:{}),
    ...(falconEyeRadar?{FALCON_EYE_RADAR:{name:RADAR_NAMES.FALCON_EYE_RADAR,instance:falconEyeRadar,read:'readFalconEyeAlerts',archive:'falconEyeAlerts'}}:{})
  });
  function safeHealth(id,name,instance){
    try{
      const raw=typeof instance?.health==='function'
        ? instance.health()
        : {running:false,radar:id,radar_name:name};
      return JSON.parse(JSON.stringify(raw,(_,v)=>typeof v==='bigint'?v.toString():v));
    }catch(e){
      return {running:false,radar:id,radar_name:name,error:String(e?.message??e),health_error:true};
    }
  }
  function radarStatus(){
    return Object.entries(radarEntries).map(([id,x])=>{
      const health=safeHealth(id,x.name,x.instance);
      return {radar:id,radar_name:x.name,running:Boolean(health.running),profile:RADAR_PROFILES[id]||null,health};
    });
  }
  function allowedOrigin(req){
    const o=req.headers.origin;if(!o||!originList.length)return null;return originList.includes(o)?o:null;
  }
  function requireTrustedBrowser(req){
    const o=allowedOrigin(req);return o&&o===req.headers.origin?o:null;
  }
  function authUser(req){
    const header=req.headers.authorization||'';if(!header.startsWith('Bearer '))return null;
    const token=header.slice(7);return verifySessionToken(token,config.auth.secret)?.sub||null;
  }
  function rateOk(key,limit=config.api.rateLimitPerMinute){
    const now=Date.now(),cut=now-60000,a=(counters.get(key)||[]).filter(t=>t>cut);
    if(a.length>=limit){counters.set(key,a);return false;}
    a.push(now);counters.set(key,a);return true;
  }
  const apiServer=http.createServer(async(req,res)=>{
    const cors=allowedOrigin(req);if(cors)res.setHeader('access-control-allow-origin',cors);
    res.setHeader('vary','Origin');res.setHeader('referrer-policy','no-referrer');res.setHeader('x-frame-options','DENY');
    if(req.method==='OPTIONS'){res.writeHead(204,{'access-control-allow-origin':cors||'null','access-control-allow-methods':'GET,PUT,POST,DELETE,OPTIONS','access-control-allow-headers':'authorization,content-type'});return res.end();}
    const clientKey=(req.socket.remoteAddress||'unknown')+'|'+(req.headers.authorization||'');
    try{
      const u=new URL(req.url,'http://localhost');
      const regionRestriction=getBinanceRegionRestriction();
      const marketDataEndpoints=new Set([
        '/api/market-radar','/api/pre-move-radar','/api/pre-move-radar-status',
        '/api/multi-analyst','/api/analyst-review-queue',
        '/api/adaptive-trader/status','/api/adaptive-trader/market-snapshot','/api/adaptive-trader/scan',
        '/api/move-radar','/api/strong-move-radar','/api/rotation-radar','/api/rotation-lag-radar',
        '/api/liquidity-absorption-radar','/api/bottom-radar','/api/kahir-radar',
        '/api/doomsday-radar','/api/almuqawim-radar','/api/professor-radar',
        '/api/coin-hunter-radar','/api/whale-accumulation-radar','/api/falcon-eye-radar',
        '/api/early-expansion-radar','/api/early-mover-case-study','/api/symbol-deep-scan',
        '/api/king','/api/king-market','/api/signal','/api/radar-alerts',
        '/api/radar-readiness-audit','/api/radar-telemetry'
      ]);
      if(regionRestriction&&marketDataEndpoints.has(u.pathname)&&['GET','POST'].includes(req.method)){
        // HTTP 451 is terminal for this Binance source, not a retryable mirror error.
        // Block every live market/analysis feed so a radar-local or persisted cache
        // cannot be presented as current. Keep health and historical outcome audits separate.
        marketRadarResponseCache.clear();
        preMoveRadarResponseCache.clear();
        return send(res,503,{
          status:'DATA_UNAVAILABLE',error:'BINANCE_REGION_RESTRICTED',
          source:'Binance Public REST',
          market_data_source:{provider:'BINANCE_SPOT_PUBLIC',status:'REGION_RESTRICTED',live:false,
            restricted_host:regionRestriction.host,restricted_path:regionRestriction.path,
            detected_at:Number(regionRestriction.at)>0?new Date(regionRestriction.at).toISOString():null,
            reason:regionRestriction.reason},
          candidates:[],watch_candidates:[],latest_prices:[],
          meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}
        });
      }
      // Low-cost liveness/configuration checks must not be starved by the mobile
      // radar feed, which polls frequently and may share an ingress IP with clients.
      const diagnosticEndpoint=req.method==='GET'&&[
        '/', '/healthz', '/readyz', '/api/deployment-info',
        '/api/adaptive-trader/status', '/api/pre-move-radar-status'
      ].includes(u.pathname);
      const rateKey=clientKey+(diagnosticEndpoint?'|DIAGNOSTIC':'|MARKET_API');
      const rateLimit=diagnosticEndpoint
        ?Math.max(300,Number(config.api.rateLimitPerMinute)||300)
        :config.api.rateLimitPerMinute;
      if(!rateOk(rateKey,rateLimit))return send(res,429,{error:'RATE_LIMITED'});
      if(u.pathname==='/'&&req.method==='GET')return send(res,200,{
        service:'RADARX_BACKEND',build_version:'Build 224',deployment_contract:'BUILD224_DHDTECH_V1',
        paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'
      });
      if(u.pathname==='/api/deployment-info'&&req.method==='GET'){
        let swarm=null;
        try{swarm=typeof radarSwarm?.snapshot==='function'?radarSwarm.snapshot():null;}catch{}
        return send(res,200,{
          service:'RADARX_BACKEND',build_version:'Build 224',deployment_contract:'BUILD224_DHDTECH_V1',
          build_identity:{
            commit:String(buildInfo?.commit||'').trim()||null,
            branch:String(buildInfo?.branch||'').trim()||null,
            source_fingerprint:String(buildInfo?.sourceFingerprint?.fingerprint||'').trim()||null,
            source_fingerprint_schema:String(buildInfo?.sourceFingerprint?.schema||'').trim()||null,
            source_fingerprint_file_count:Math.max(0,Math.trunc(Number(buildInfo?.sourceFingerprint?.file_count)||0)),
            source_fingerprint_byte_count:Math.max(0,Math.trunc(Number(buildInfo?.sourceFingerprint?.byte_count)||0))
          },
          runtime_environment:String(config.environment||'unknown'),
          radar_autostart_enabled:config.radarControl?.autostart===true||
            (config.radarControl?.autostart!==false&&String(config.environment||'').toLowerCase()!=='staging'),
          staging_live_workers_require_explicit_opt_in:true,
          expected_radars:12,registered_radars:Number(swarm?.registered_count)||0,
          radar_swarm_status:String(swarm?.status||'UNAVAILABLE'),
          pre_move_scanner_ready:Boolean(preMoveRadarScanner),
          pre_move_scanner_contract:preMoveRadarScanner?{
            configured_cycle_scan_limit:Math.max(0,Math.trunc(Number(preMoveRadarScanner.config?.preMoveCycleScanLimit)||0)),
            hosted_cycle_scan_cap:PRE_MOVE_HOSTED_MAX_DEEP_SCAN_PER_CYCLE,
            public_deep_scan_hard_cap:PRE_MOVE_MAX_DEEP_SCAN_PER_CYCLE,
            max_concurrent_deep_scans:PRE_MOVE_MAX_CONCURRENT_DEEP_SCANS,
            background_interval_ms:preMoveBackgroundWorkerState.interval_ms,
            scan_timeout_ms:Math.max(250,Math.min(45000,Math.trunc(Number(preMoveRadarScanner.config?.preMoveScanTimeoutMs)||45000))),
            ticker_activity_watch_contract:{...PRE_MOVE_TICKER_ACTIVITY_WATCH_CONTRACT}
          }:null,
          analyst_system:{
            expected_analysts:MULTI_ANALYST_NAMES.length,
            engine_configured:Boolean(multiAnalystRadar),
            review_bridge_installed:pushManager?.__radarAnalystReviewBridgeInstalled===true
          },
          market:'BINANCE_SPOT_USDT',paper_trading:true,real_order_execution:false,
          confidence_score:'UNKNOWN',push:await notificationTransportSnapshot(),
          storage:storageInfo&&typeof storageInfo==='object'?{
            persistent:storageInfo.persistent===true,
            directory:storageInfo.directory??null,
            mount_path:storageInfo.mount_path??null,
            filesystem:storageInfo.filesystem??null,
            source:String(storageInfo.source||'UNKNOWN'),
            detected_mounts:Array.isArray(storageInfo.detected_mounts)?storageInfo.detected_mounts.slice(0,40):[]
          }:{
            persistent:false,directory:null,mount_path:null,filesystem:null,source:'NOT_CONFIGURED',detected_mounts:[]
          }
        });
      }
      if(u.pathname==='/api/adaptive-trader/status'&&req.method==='GET'){
        if(!adaptiveTraderWorker||typeof adaptiveTraderWorker.snapshot!=='function')return send(res,503,{
          status:'UNAVAILABLE',enabled:false,running:false,in_flight:false,
          error:'ADAPTIVE_TRADER_WORKER_UNAVAILABLE',missed_movers:[],
          memory:{resolved_samples:0,unresolved_samples:0,history_rows:0,potential_missed_movers:0},
          notification_transport:await notificationTransportSnapshot(),
          paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'
        });
        return send(res,200,{service:'RADARX_ADAPTIVE_TRADER_SIDECAR',...adaptiveTraderWorker.snapshot(),
          notification_transport:await notificationTransportSnapshot()});
      }
      if(u.pathname==='/api/adaptive-trader/scan'&&req.method==='POST'){
        if(!adaptiveTraderWorker||typeof adaptiveTraderWorker.runOnce!=='function'||typeof adaptiveTraderWorker.snapshot!=='function'){
          return send(res,503,{status:'UNAVAILABLE',error:'ADAPTIVE_TRADER_WORKER_UNAVAILABLE',paper_trading:true,real_order_execution:false});
        }
        let payload;
        try{payload=await body(req,1024);}catch(error){
          return send(res,400,{status:'INVALID_REQUEST',error:error?.message==='BODY_TOO_LARGE'?'BODY_TOO_LARGE':'INVALID_JSON',
            paper_trading:true,real_order_execution:false});
        }
        let requestedLimit;
        if(payload.limit!==undefined){
          requestedLimit=Number(payload.limit);
          if(!Number.isInteger(requestedLimit)||requestedLimit<40||requestedLimit>120){
            return send(res,400,{status:'INVALID_REQUEST',error:'ADAPTIVE_TRADER_SCAN_LIMIT_MUST_BE_40_TO_120',
              paper_trading:true,real_order_execution:false});
          }
        }
        const before=adaptiveTraderWorker.snapshot();
        if(before.enabled!==true){
          return send(res,503,{status:'STOPPED',error:'ADAPTIVE_TRADER_WORKER_NOT_RUNNING',worker:before,paper_trading:true,real_order_execution:false});
        }
        if(before.in_flight===true){
          return send(res,202,{status:'SCANNING',message:'ADAPTIVE_TRADER_SCAN_ALREADY_IN_FLIGHT',
            requested_limit:requestedLimit??before.scan_limit??80,worker:before,paper_trading:true,real_order_execution:false});
        }
        const now=Date.now(),cooldownMs=60_000,remaining=cooldownMs-(now-lastAdaptiveTraderManualScanAt);
        if(lastAdaptiveTraderManualScanAt>0&&remaining>0){
          return send(res,429,{status:'RATE_LIMITED',error:'ADAPTIVE_TRADER_SCAN_COOLDOWN',
            retry_after_ms:remaining,worker:before,paper_trading:true,real_order_execution:false});
        }
        lastAdaptiveTraderManualScanAt=now;
        // runOnce marks the worker in-flight before its first await. Respond immediately;
        // the dashboard polls /status for a completed, persisted learning cycle.
        try{
          Promise.resolve(adaptiveTraderWorker.runOnce({limit:requestedLimit})).catch(error=>{
            console.warn('[ADAPTIVE_TRADER_MANUAL_SCAN_FAILED] '+String(error?.message??error).slice(0,160));
          });
        }catch(error){
          return send(res,500,{status:'FAILED',error:'ADAPTIVE_TRADER_SCAN_START_FAILED',
            reason:String(error?.message??error).slice(0,160),paper_trading:true,real_order_execution:false});
        }
        return send(res,202,{status:'SCAN_STARTED',requested_at:new Date(now).toISOString(),
          requested_limit:requestedLimit??before.scan_limit??80,worker:adaptiveTraderWorker.snapshot(),
          paper_trading:true,real_order_execution:false});
      }
      if(u.pathname==='/api/adaptive-trader/market-snapshot'&&req.method==='GET'){
        if(typeof adaptiveTraderSnapshotProvider!=='function')return send(res,503,{
          status:'DATA_UNAVAILABLE',error:'ADAPTIVE_TRADER_MARKET_DATA_UNAVAILABLE',candidates:[],latest_prices:[],
          meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',engine:'ADAPTIVE_TRADER_SIDECAR_V1'}
        });
        const rawLimit=Number(u.searchParams.get('limit')||60);
        const requested=Math.max(40,Math.min(120,Math.trunc(Number.isFinite(rawLimit)?rawLimit:60)));
        const limit=requested<=40?40:requested<=60?60:requested<=100?80:120;
        try{
          const snapshot=await adaptiveTraderSnapshotProvider({limit});
          if(!snapshot||!Array.isArray(snapshot.candidates)||snapshot.meta?.paper_trading!==true||
             snapshot.meta?.real_order_execution!==false||snapshot.meta?.engine!=='ADAPTIVE_TRADER_SIDECAR_V1'){
            return send(res,503,{status:'DATA_UNAVAILABLE',error:'ADAPTIVE_TRADER_CONTRACT_INVALID',candidates:[],latest_prices:[],
              meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',engine:'ADAPTIVE_TRADER_SIDECAR_V1'}});
          }
          return send(res,snapshot.meta?.live===true?200:503,snapshot);
        }catch(error){
          return send(res,502,{status:'DATA_UNAVAILABLE',error:'ADAPTIVE_TRADER_MARKET_DATA_FETCH_FAILED',
            reason:String(error?.message??error).slice(0,140),candidates:[],latest_prices:[],
            meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',engine:'ADAPTIVE_TRADER_SIDECAR_V1'}});
        }
      }
      if(u.pathname==='/healthz'&&req.method==='GET')return send(res,200,{
        ...safeHealth('MONITOR','MONITOR',monitor),
        move_radar:safeHealth('RADAR1',RADAR_NAMES.MOVE_RADAR,moveSentinel),
        strong_move_radar:safeHealth('RADAR2',RADAR_NAMES.STRONG_MOVE_RADAR,strongMoveRadar),
        rotation_lag_radar:safeHealth('RADAR3',RADAR_NAMES.ROTATION_LAG_RADAR,rotationLagRadar),
        liquidity_absorption_radar:safeHealth('RADAR4',RADAR_NAMES.LIQUIDITY_ABSORPTION_RADAR,liquidityAbsorptionRadar),
        kahir_radar:safeHealth('RADAR5',RADAR_NAMES.KAHIR_RADAR,kahirRadar),
        doomsday_radar:safeHealth('RADAR6',RADAR_NAMES.DOOMSDAY_RADAR,doomsdayRadar),
        almuqawim_radar:safeHealth('RADAR7',RADAR_NAMES.ALMUQAWIM_RADAR,alMuqawimRadar),
        professor_radar:safeHealth('PROFESSOR_RADAR',RADAR_NAMES.PROFESSOR_RADAR,professorRadar),
        early_expansion_radar:safeHealth('RADAR8',RADAR_NAMES.EARLY_EXPANSION_RADAR,earlyExpansionRadar),
        coin_hunter_radar:safeHealth('COIN_HUNTER_RADAR',RADAR_NAMES.COIN_HUNTER_RADAR,coinHunterRadar),
        whale_accumulation_radar:safeHealth('WHALE_ACCUMULATION_RADAR',RADAR_NAMES.WHALE_ACCUMULATION_RADAR,whaleAccumulationRadar),
        falcon_eye_radar:safeHealth('FALCON_EYE_RADAR',RADAR_NAMES.FALCON_EYE_RADAR,falconEyeRadar)
      });
      if(u.pathname==='/api/radar-telemetry'&&req.method==='GET'){
        const limit=Math.max(1,Math.min(500,Math.trunc(Number(u.searchParams.get('limit')||100))));
        let swarm=null;
        try{swarm=typeof radarSwarm?.snapshot==='function'?radarSwarm.snapshot():null;}catch{}
        return send(res,200,{...radarTelemetry.snapshot({limit}),radars:radarStatus(),swarm,
          meta:{build_version:'Build 224',market:'SPOT',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
      }
      if(u.pathname==='/radar-telemetry'&&req.method==='GET'){
        res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff','x-frame-options':'DENY'});
        res.end(renderRadarTelemetryDashboard());return;
      }
      if(u.pathname==='/api/radar-readiness-audit'&&req.method==='GET'){
        let swarm=null,candleCache=null,warmupReport=null;
        try{swarm=typeof radarSwarm?.snapshot==='function'?radarSwarm.snapshot():null;}catch{}
        try{
          const cache=earlyExpansionRadar?.marketWideKlineCache;
          candleCache=typeof cache?.health==='function'?cache.health():null;
          warmupReport=cache?.lastWarmupReport||null;
        }catch{}
        let analystRuntime={configured:false,running:false,monitorStats:null,assessments:[],queue:null};
        if(multiAnalystRadar){
          const monitorStats=multiAnalystRadar.monitorStats&&typeof multiAnalystRadar.monitorStats==='object'
            ?{...multiAnalystRadar.monitorStats}:null;
          let assessments=[],queue=null;
          try{
            assessments=typeof multiAnalystRadar.latestAssessments==='function'
              ?multiAnalystRadar.latestAssessments({limit:100}):[];
          }catch(error){
            if(monitorStats)monitorStats.last_error='ASSESSMENT_READ_FAILED: '+String(error?.message??error).slice(0,160);
            else analystRuntime.assessment_read_error=String(error?.message??error).slice(0,160);
          }
          try{
            queue=typeof multiAnalystRadar.radarReviewQueueSnapshot==='function'
              ?multiAnalystRadar.radarReviewQueueSnapshot():null;
          }catch(error){
            if(monitorStats)monitorStats.last_error='REVIEW_QUEUE_READ_FAILED: '+String(error?.message??error).slice(0,160);
          }
          analystRuntime={
            configured:true,running:multiAnalystRadar.running===true,monitorStats,
            assessments:Array.isArray(assessments)?assessments:[],queue,
            maxAssessmentAgeMs:Number(multiAnalystRadar.config?.radarReviewAssessmentTtlMs)||180000
          };
        }
        return send(res,200,buildRadarReadinessAudit({
          radars:radarStatus(),swarm,telemetry:radarTelemetry.snapshot({limit:500}),
          candleCache,warmupReport,analystRuntime,now:Date.now()
        }));
      }
      if(u.pathname==='/api/radar-outcomes'&&req.method==='GET'){
        try{
          const state=typeof store?.getRadarSignalOutcomes==='function'
            ? await store.getRadarSignalOutcomes() : emptyRadarSignalOutcomeState();
          const worker=typeof radarSignalOutcomeWorker?.snapshot==='function'
            ? radarSignalOutcomeWorker.snapshot() : {service:'RADAR_SIGNAL_OUTCOME_WORKER_V1',running:false,last_error:'WORKER_NOT_CONFIGURED'};
          let adaptive=null;
          try{adaptive=typeof adaptiveTraderWorker?.snapshot==='function'?adaptiveTraderWorker.snapshot():null;}catch{}
          const learning=adaptive?.cognitive_brain?.radar_outcome_learning||null;
          return send(res,200,{
            ...buildRadarSignalOutcomeReport(state,Date.now()),worker,
            cognitive_learning:learning?{
              version:learning.version,at:learning.at,source:learning.source,scope:learning.scope,
              capture:learning.capture||{},training_records:learning.training_records||{'60m':0,'24h':0},
              case_study_count:Number(learning.case_study_count)||0,
              case_studies:Array.isArray(learning.case_studies)?learning.case_studies.slice(0,50):[],
              policy:learning.policy||{automatic_weight_update:false,entry_gate_changes:false,real_order_execution:false}
            }:null,
            cognitive_decisions:Array.isArray(adaptive?.cognitive_brain?.recent_journal)
              ?adaptive.cognitive_brain.recent_journal.slice(0,30).map(row=>({
                id:row.id,symbol:row.symbol,decision:row.decision,reason_codes:row.reason_codes,
                predicted_up_probability:row.predicted_up_probability,
                market_motive_assessment:row.market_motive_assessment||null,
                outcome_learning_adjustment:row.outcome_learning_adjustment??0,
                outcome_learning_horizons:row.outcome_learning_horizons||[],
                outcome:row.outcome??null,return_pct:row.return_pct??null
              })):[],
            adaptive_worker_status:adaptive?.status||'UNAVAILABLE'
          });
        }catch(error){
          return send(res,503,{error:String(error?.message??error),scope:'EMITTED_ARCHIVED_ALERTS_ONLY',
            policy:{paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
        }
      }
      if(u.pathname==='/api/radar-missed-movers'&&req.method==='GET'){
        try{
          if(typeof store?.readScanJourneyCycles!=='function'||typeof store?.readRecent!=='function')
            return send(res,503,{error:'MISSED_MOVER_AUDIT_STORE_UNAVAILABLE',scope:'RADAR8_SCAN_JOURNEY_CROSS_RADAR_ALERT_AUDIT',
              policy:{paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
          const requested=Math.trunc(Number(u.searchParams.get('cycles')||150));
          const cycleLimit=Math.max(20,Math.min(300,Number.isFinite(requested)?requested:150));
          const now=Date.now();
          if(missedMoverAuditCache.report&&missedMoverAuditCache.cycles===cycleLimit&&now-missedMoverAuditCache.at<60_000)
            return send(res,200,missedMoverAuditCache.report);
          const cycles=await store.readScanJourneyCycles({limit:cycleLimit});
          const toMs=value=>{
            if(value===null||value===undefined||value===''||value==='.INCOMPLETE')return null;
            const numeric=Number(value);
            if(Number.isFinite(numeric)&&numeric>0)return Math.trunc(numeric<1e12?numeric*1000:numeric);
            if(typeof value==='string'){const parsed=Date.parse(value);if(Number.isFinite(parsed)&&parsed>0)return parsed;}
            return null;
          };
          const cycleTimes=cycles.map(cycle=>toMs(cycle?.started_at)).filter(value=>value!==null&&value<=now);
          const latestCycleTime=cycles.map(cycle=>toMs(cycle?.completed_at)).filter(value=>value!==null&&value<=now)
            .reduce((latest,value)=>Math.max(latest,value),0);
          const sinceMs=cycleTimes.length?Math.max(0,Math.min(...cycleTimes)-15*60_000):Math.max(0,now-45*24*60*60*1000);
          const alertTailLimit=2000;
          const alertsByRadar={};
          const archiveReadFailures=[];
          const archiveTruncatedRadars=[];
          const archiveResults=await Promise.all(RADAR_OUTCOME_ARCHIVES.map(async radar=>{
            try{
              const archivePath=store.files?.[radar.archive];
              if(typeof archivePath!=='string'||!archivePath)throw new Error('ALERT_ARCHIVE_PATH_UNAVAILABLE');
              try{await statFile(archivePath);}catch(error){throw new Error('ALERT_ARCHIVE_FILE_UNAVAILABLE:'+String(error?.code||error?.message||'UNKNOWN'));}
              const recent=await store.readRecent(radar.archive,alertTailLimit);
              const rows=(Array.isArray(recent)?recent:[]).filter(row=>{
                const at=[row?.detected_at,row?.detectedAt,row?.signal_at,row?.created_at,row?.event_at,row?.timestamp,row?.processed_at]
                  .map(toMs).find(value=>value!==null)??null;
                return at!==null&&at>=sinceMs&&at<=Math.max(now,latestCycleTime);
              });
              return {radar:radar.id,rows,tail_count:Array.isArray(recent)?recent.length:0,failed:false};
            }catch(error){
              return {radar:radar.id,rows:[],tail_count:0,failed:true,reason:String(error?.message??error).slice(0,160)};
            }
          }));
          for(const result of archiveResults){
            alertsByRadar[result.radar]=result.rows;
            if(result.failed)archiveReadFailures.push({radar:result.radar,reason:result.reason});
            if(result.tail_count>=alertTailLimit)archiveTruncatedRadars.push(result.radar);
          }
          const report=buildRadarMissedMoverAuditReport({cycles,alertsByRadar,now});
          report.archive_read_failures=archiveReadFailures;
          report.archive_tail_limit_per_radar=alertTailLimit;
          report.archive_truncated_radars=archiveTruncatedRadars;
          report.alert_archive_reads_complete=archiveReadFailures.length===0&&archiveTruncatedRadars.length===0;
          if(!report.alert_archive_reads_complete){
            report.status='PARTIAL_ARCHIVE_COVERAGE';
            report.interpretation.missed_mover_counts_valid=false;
          }else{
            report.interpretation.missed_mover_counts_valid=true;
          }
          missedMoverAuditCache={at:now,cycles:cycleLimit,report};
          return send(res,200,report);
        }catch(error){
          return send(res,503,{error:String(error?.message??error),scope:'RADAR8_SCAN_JOURNEY_CROSS_RADAR_ALERT_AUDIT',
            policy:{paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
        }
      }
      if(u.pathname==='/api/radar-status'&&req.method==='GET')return send(res,200,{radars:radarStatus(),meta:{paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
      if(u.pathname==='/api/radar-swarm-status'&&req.method==='GET'){
        let swarm={status:'UNAVAILABLE',expected_count:12,registered_count:0,running_count:0,failed_count:0,missing_count:12,radars:[]};
        try{if(typeof radarSwarm?.snapshot==='function')swarm=radarSwarm.snapshot();}catch(error){swarm={...swarm,status:'ERROR',error:String(error?.message??error)};}
        return send(res,200,{swarm,meta:{paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
      }
      if(u.pathname==='/api/radar-control'&&(req.method==='POST'||req.method==='GET')){
        const radar=String(u.searchParams.get('radar')||'').trim().toUpperCase();
        const action=String(u.searchParams.get('action')||'').trim().toLowerCase();
        const entry=radarEntries[radar];
        if(!entry?.instance)return send(res,404,{error:'RADAR_NOT_AVAILABLE',radar});
        if(!['start','stop'].includes(action))return send(res,400,{error:'INVALID_RADAR_ACTION',radar});
        try{
          if(action==='start')await Promise.resolve(entry.instance.start());else await Promise.resolve(entry.instance.stop());
        }catch(e){return send(res,503,{error:'RADAR_CONTROL_FAILED',message:String(e?.message??e),radar,action});}
        const health=entry.instance.health?.()||{running:false};
        return send(res,200,{ok:true,radar,radar_name:entry.name,running:Boolean(health.running),status:health,meta:{paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
      }
      if(u.pathname==='/api/radar-alerts'&&req.method==='GET'){
        const radar=String(u.searchParams.get('radar')||'ALL').trim().toUpperCase();
        const sinceRaw=Number(u.searchParams.get('since')||0);
        const sinceMs=Number.isFinite(sinceRaw)?Math.max(0,sinceRaw):0;
        const sinceId=String(u.searchParams.get('since_id')||'');
        const oldestFirst=['1','true','asc'].includes(String(u.searchParams.get('oldest_first')||'').trim().toLowerCase());
        const limit=Math.max(1,Math.min(100,Math.trunc(Number(u.searchParams.get('limit')||20))));
        const entries=radar==='ALL'?Object.entries(radarEntries):radarEntries[radar]?[[radar,radarEntries[radar]]]:null;
        if(!entries)return send(res,400,{error:'INVALID_RADAR',radar});
        // Keep durable Falcon Eye history replayable even if its scanner failed to initialize.
        if(oldestFirst&&radar==='ALL'&&!entries.some(([id])=>id==='FALCON_EYE_RADAR')&&
          typeof store?.readAlertPage==='function'){
          entries.push(['FALCON_EYE_RADAR',{name:RADAR_NAMES.FALCON_EYE_RADAR,read:'readFalconEyeAlerts',archive:'falconEyeAlerts'}]);
        }
        const alerts=[];
        for(const [radarId,entry] of entries){
          if(oldestFirst&&entry.archive&&typeof store?.readAlertPage==='function'){
            const rows=await store.readAlertPage(entry.archive,{sinceMs,sinceId,radar:radarId,limit:limit+1});
            for(const row of rows)alerts.push({...decorateRadarAlert(row,entry.name),
              replay_cursor_at:row.replay_cursor_at,replay_cursor_id:row.replay_cursor_id});
            continue;
          }
          if(typeof store?.[entry.read]!=='function')continue;
          const rows=await store[entry.read]({sinceMs,limit});
          for(const row of rows)alerts.push(decorateRadarAlert(row,entry.name));
        }
        if(oldestFirst){
          const time=a=>Number(a.replay_cursor_at??a.processed_at??a.detected_at??0);
          const key=a=>String(a.replay_cursor_id||((a.radar||'UNKNOWN_RADAR')+'|'+(a.id||'')));
          alerts.sort((a,b)=>time(a)-time(b)||key(a).localeCompare(key(b)));
          const hasMore=alerts.length>limit;
          const page=alerts.slice(0,limit);
          const last=page[page.length-1];
          return send(res,200,{
            alerts:page,oldest_first:true,has_more:hasMore,
            next_cursor:last?{since:Number(last.replay_cursor_at??last.processed_at??last.detected_at??0),since_id:key(last)}:{since:sinceMs,since_id:sinceId},
            radars:radarStatus(),meta:{paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',detected_timezone:'Asia/Aden',time_format:'12h'}
          });
        }
        alerts.sort((a,b)=>Number(b.processed_at||b.detected_at||0)-Number(a.processed_at||a.detected_at||0));
        return send(res,200,{alerts:alerts.slice(0,limit),radars:radarStatus(),meta:{paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',detected_timezone:'Asia/Aden',time_format:'12h'}});
      }
      if(u.pathname==='/readyz'&&req.method==='GET'){
        const h=monitor.health();
        const restriction=getBinanceRegionRestriction();
        const ok=!restriction&&h.database.state==='LIVE'&&(h.websocket.state==='LIVE'||h.rest.state==='LIVE');
        return send(res,ok?200:503,{
          ready:ok,health:h,
          market_data_source:restriction?{
            provider:'BINANCE_SPOT_PUBLIC',status:'REGION_RESTRICTED',live:false,
            restricted_host:restriction.host,restricted_path:restriction.path,
            detected_at:Number(restriction.at)>0?new Date(restriction.at).toISOString():null
          }:{provider:'BINANCE_SPOT_PUBLIC',status:ok?'AVAILABLE':'NOT_READY',live:ok}
        });
      }
      if(u.pathname==='/api/move-radar'&&req.method==='GET'){
        if(!moveSentinel)return send(res,503,{error:'MOVE_RADAR_UNAVAILABLE'});
        const sinceRaw=Number(u.searchParams.get('since')||0);
        const limit=Math.max(1,Math.min(100,Math.trunc(Number(u.searchParams.get('limit')||50))));
        try{
          const alerts=typeof store.readMoveAlerts==='function'
            ? await store.readMoveAlerts({sinceMs:Number.isFinite(sinceRaw)?Math.max(0,sinceRaw):0,limit})
            : [];
          return send(res,200,{
            meta:{live:moveSentinel.health().running===true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'MOVE_RADAR'},
            source:'Binance Public REST/WS',
            as_of:new Date(Date.now()).toISOString(),
            monitoring:moveSentinel.health(),
            thresholds:{move_pct:moveConfig.thresholdPct??1,market:'SPOT'},
            alerts
          });
        }catch(e){
          return send(res,503,{error:String(e?.message??e),alerts:[],meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'MOVE_RADAR'}});
        }
      }
      if(u.pathname==='/api/strong-move-radar'&&req.method==='GET'){
        if(!strongMoveRadar)return send(res,503,{error:'STRONG_MOVE_RADAR_UNAVAILABLE'});
        const sinceRaw=Number(u.searchParams.get('since')||0);
        const limit=Math.max(1,Math.min(100,Math.trunc(Number(u.searchParams.get('limit')||50))));
        try{
          const alerts=typeof store.readStrongMoveAlerts==='function'
            ? await store.readStrongMoveAlerts({sinceMs:Number.isFinite(sinceRaw)?Math.max(0,sinceRaw):0,limit})
            : [];
          const health=strongMoveRadar.health();
          return send(res,200,{
            meta:{live:health.running===true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'STRONG_MOVE_RADAR'},
            source:'Binance Public REST',
            as_of:new Date(Date.now()).toISOString(),
            monitoring:health,
            thresholds:{min_score:Number(config.strongMoveRadar?.minScore??76),market:'SPOT',fast_timeframe:'1m',confirmation_timeframe:'5m'},
            algorithms:health.algorithms||[],
            alerts
          });
        }catch(e){
          return send(res,503,{error:String(e?.message??e),alerts:[],meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'STRONG_MOVE_RADAR'}});
        }
      }
      if((u.pathname==='/api/rotation-radar'||u.pathname==='/api/rotation-lag-radar')&&req.method==='GET'){
        if(!rotationLagRadar)return send(res,503,{error:'ROTATION_LAG_RADAR_UNAVAILABLE',alerts:[],candidates:[]});
        const sinceRaw=Number(u.searchParams.get('since')||0),limit=Math.max(1,Math.min(100,Math.trunc(Number(u.searchParams.get('limit')||50))));
        const runNow=String(u.searchParams.get('scan')||'')==='1';
        try{
          let scanResult={requested:runNow,completed:!runNow,error:null};
          if(runNow){const before=rotationLagRadar.health?.()||{};
            if(before.running!==true)scanResult={requested:true,completed:false,error:'RADAR_NOT_RUNNING'};
            else if(before.busy===true)scanResult={requested:true,completed:false,error:'SCAN_IN_PROGRESS'};
            else{const result=await rotationLagRadar.tick(),after=rotationLagRadar.health?.()||{};
              scanResult={requested:true,completed:result===true,error:result===true?null:(after.last_error||'SCAN_FAILED')};}}
          const alerts=typeof store.readRotationAlerts==='function'?await store.readRotationAlerts({sinceMs:Number.isFinite(sinceRaw)?Math.max(0,sinceRaw):0,limit}):[];
          const health=rotationLagRadar.health(),candidates=typeof rotationLagRadar.snapshot==='function'?rotationLagRadar.snapshot(limit):[];
          return send(res,200,{meta:{live:health.running===true&&health.last_scan_at!=null,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'ROTATION_LAG_RADAR'},
            source:'Binance Public REST',as_of:new Date(Date.now()).toISOString(),monitoring:health,scan:scanResult,candidates,diagnostics:health.decision_diagnostics||{},
            thresholds:{min_score:Number(config.rotationRadar?.minScore??78),min_confirmations:Number(config.rotationRadar?.minConfirmations??4),watch_min_score:72,watch_min_volume_ratio:1.12,watch_min_trade_ratio:1.05,market:'SPOT',primary_timeframe:'15m',confirmation_timeframe:'1h'},
            algorithms:health.algorithms||[],alerts});
        }catch(e){return send(res,503,{error:String(e?.message??e),alerts:[],candidates:[],meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'ROTATION_LAG_RADAR'}});}
      }
      if(u.pathname==='/api/liquidity-absorption-radar'&&req.method==='GET'){
        if(!liquidityAbsorptionRadar)return send(res,503,{error:'LIQUIDITY_ABSORPTION_RADAR_UNAVAILABLE'});
        const sinceRaw=Number(u.searchParams.get('since')||0);
        const limit=Math.max(1,Math.min(100,Math.trunc(Number(u.searchParams.get('limit')||50))));
        try{
          const alerts=typeof store.readLiquidityAbsorptionAlerts==='function'
            ? await store.readLiquidityAbsorptionAlerts({sinceMs:Number.isFinite(sinceRaw)?Math.max(0,sinceRaw):0,limit})
            : [];
          const health=liquidityAbsorptionRadar.health();
          return send(res,200,{
            meta:{live:health.running===true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'LIQUIDITY_ABSORPTION_RADAR'},
            source:'Binance Public REST',
            as_of:new Date(Date.now()).toISOString(),
            monitoring:health,
            profile:RADAR_PROFILES.LIQUIDITY_ABSORPTION_RADAR,
            thresholds:{min_score:Number(config.liquidityAbsorptionRadar?.minScore??83),min_confirmations:Number(config.liquidityAbsorptionRadar?.minConfirmations??6),market:'SPOT',fast_timeframe:'1m',confirmation_timeframe:'5m'},
            algorithms:health.algorithms||[],
            alerts
          });
        }catch(e){
          return send(res,503,{error:String(e?.message??e),alerts:[],meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'LIQUIDITY_ABSORPTION_RADAR'}});
        }
      }
      if(u.pathname==='/api/bottom-radar'&&req.method==='GET'){
        if(!marketRadar)return send(res,503,{error:'BOTTOM_RADAR_UNAVAILABLE'});
        const quote=String(u.searchParams.get('quote')||'USDT').trim().toUpperCase();
        const limit=u.searchParams.get('limit')||'10';
        try{
          return send(res,200,await marketRadar.scanBottom({quote,limit}));
        }catch(e){
          const m=String(e?.message??e);
          const status=/INVALID_QUOTE|INVALID_EXCHANGE_INFO/.test(m)?400:/RATE_LIMIT|TIMEOUT|UNAVAILABLE|FAILED|NETWORK|FETCH|ECONN|ENOTFOUND|ETIMEDOUT/.test(m)?502:500;
          return send(res,status,{error:m,meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'BOTTOM_REVERSAL'},source:'Binance Public REST',candidates:[]});
        }
      }
      if(u.pathname==='/api/kahir-radar'&&req.method==='GET'){
        if(!kahirRadar)return send(res,503,{error:'KAHIR_RADAR_UNAVAILABLE',meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'KAHIR_RADAR'},candidates:[]});
        const sinceRaw=Number(u.searchParams.get('since')||0);
        const limit=Math.max(1,Math.min(50,Math.trunc(Number(u.searchParams.get('limit')||20))));
        try{
          const runNow=String(u.searchParams.get('scan')||'').trim()==='1';
          let immediateScanError=null;
          if(runNow && kahirRadar.health().running===true && !kahirRadar.health().busy) {
            try{ await kahirRadar.tick(); }
            catch(e){ immediateScanError=String(e?.message??e); }
          }
          const alerts=typeof store.readKahirAlerts==='function'
            ? await store.readKahirAlerts({sinceMs:Number.isFinite(sinceRaw)?Math.max(0,sinceRaw):0,limit})
            : [];
          const health=kahirRadar.health();
          const snapshot=kahirRadar.snapshot(limit);
          return send(res,200,{...snapshot,monitoring:health,alerts,
            scan:{requested:runNow,completed:immediateScanError===null&&health.last_scan_at!=null,error:immediateScanError||health.last_error||null},
            meta:{...(snapshot.meta||{}),live:health.running===true,radar:'KAHIR_RADAR',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
        }catch(e){
          return send(res,503,{error:String(e?.message??e),candidates:[],alerts:[],monitoring:kahirRadar.health(),meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'KAHIR_RADAR'}});
        }
      }
      if(u.pathname==='/api/doomsday-radar'&&req.method==='GET'){
        if(!doomsdayRadar)return send(res,503,{error:'DOOMSDAY_RADAR_UNAVAILABLE',candidates:[],meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'DOOMSDAY_RADAR'}});
        const sinceRaw=Number(u.searchParams.get('since')||0);
        const limit=Math.max(1,Math.min(50,Math.trunc(Number(u.searchParams.get('limit')||10))));
        const runNow=String(u.searchParams.get('scan')||'').trim()==='1';
        const rawSymbols=String(u.searchParams.get('symbols')||'').trim();
        const symbols=rawSymbols?rawSymbols.split(',').map(x=>String(x).trim().toUpperCase()).filter(Boolean):[];
        try{
          let immediateScanError=null;
          if(runNow){
            if(symbols.length) await doomsdayRadar.scanSymbols(symbols);
            else if(!doomsdayRadar.health().running) { doomsdayRadar.start(); }
            else if(!doomsdayRadar.health().busy) await doomsdayRadar.tick();
          }
          const alerts=typeof store.readDoomsdayAlerts==='function'
            ? await store.readDoomsdayAlerts({sinceMs:Number.isFinite(sinceRaw)?Math.max(0,sinceRaw):0,limit})
            : [];
          const health=doomsdayRadar.health();
          const snapshot=doomsdayRadar.snapshot(limit);
          return send(res,200,{...snapshot,monitoring:health,alerts,
            scan:{requested:runNow,symbols,completed:immediateScanError===null&&health.last_scan_at!=null,error:immediateScanError||health.last_error||null},
            thresholds:{min_early_score:Number(config.doomsdayRadar?.minEarlyScore??78),min_ignition_score:Number(config.doomsdayRadar?.minIgnitionScore??82),min_volume_ratio:Number(config.doomsdayRadar?.minVolumeRatio??1.35),max_24h_move_pct:Number(config.doomsdayRadar?.max24hMovePct??18)},
            meta:{...(snapshot.meta||{}),live:health.running===true,radar:'DOOMSDAY_RADAR',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
        }catch(e){
          return send(res,503,{error:String(e?.message??e),candidates:[],alerts:[],monitoring:doomsdayRadar.health(),meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'DOOMSDAY_RADAR'}});
        }
      }
      if(u.pathname==='/api/almuqawim-radar'&&req.method==='GET'){
        if(!alMuqawimRadar)return send(res,503,{error:'ALMUQAWIM_RADAR_UNAVAILABLE'});
        const sinceRaw=Number(u.searchParams.get('since')||0);
        const limit=Math.max(1,Math.min(100,Math.trunc(Number(u.searchParams.get('limit')||20))));
        try{
          const alerts=typeof store.readAlMuqawimAlerts==='function'
            ? await store.readAlMuqawimAlerts({sinceMs:Number.isFinite(sinceRaw)?Math.max(0,sinceRaw):0,limit})
            : [];
          const health=alMuqawimRadar.health();
          return send(res,200,{
            meta:{live:health.running===true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'ALMUQAWIM_RADAR'},
            source:'Binance Public REST',
            as_of:new Date(Date.now()).toISOString(),
            monitoring:health,
            thresholds:{min_score:Number(config.alMuqawimRadar?.minScore??82),ma_period:Number(config.alMuqawimRadar?.maPeriod??50),market:'SPOT',timeframes:['4h','1h','15m']},
            algorithms:health.algorithms||[],
            alerts
          });
        }catch(e){
          return send(res,503,{error:String(e?.message??e),alerts:[],meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'ALMUQAWIM_RADAR'}});
        }
      }
      if(u.pathname==='/api/professor-radar'&&req.method==='GET'){
        if(!professorRadar)return send(res,503,{error:'PROFESSOR_RADAR_UNAVAILABLE',candidates:[],streams:{items:[]},news:{items:[]},meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'PROFESSOR_RADAR'}});
        const sinceRaw=Number(u.searchParams.get('since')||0);
        const limit=Math.max(1,Math.min(50,Math.trunc(Number(u.searchParams.get('limit')||10))));
        try{
          const runNow=String(u.searchParams.get('scan')||'').trim()==='1';
          let immediateScanError=null;
          const healthBefore=professorRadar.health();
          if(runNow&&healthBefore.running===true&&!healthBefore.busy){
            try{await professorRadar.tick();}catch(e){immediateScanError=String(e?.message??e);}
          }
          const alerts=typeof store.readProfessorAlerts==='function'
            ? await store.readProfessorAlerts({sinceMs:Number.isFinite(sinceRaw)?Math.max(0,sinceRaw):0,limit})
            : [];
          const health=professorRadar.health();
          const snapshot=professorRadar.snapshot(limit);
          return send(res,200,{...snapshot,monitoring:health,alerts,
            scan:{requested:runNow,completed:immediateScanError===null&&health.last_scan_at!=null,error:immediateScanError||health.last_error||null},
            meta:{...(snapshot.meta||{}),live:health.running===true,radar:'PROFESSOR_RADAR',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
        }catch(e){
          return send(res,503,{error:String(e?.message??e),candidates:[],alerts:[],meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'PROFESSOR_RADAR'}});
        }
      }
      if(u.pathname==='/api/coin-hunter-radar'&&req.method==='GET'){
        if(!coinHunterRadar)return send(res,503,{error:'COIN_HUNTER_RADAR_UNAVAILABLE',radar:'COIN_HUNTER_RADAR',radar_name:'🎯 صائد العملات',candidates:[],meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'},data_policy:{closed_candles_only:true,no_fake_data:true,spot_only:true}});
        const quote=String(u.searchParams.get('quote')||config.coinHunterRadar?.quote||'USDT').trim().toUpperCase();
        const limit=Math.max(1,Math.min(50,Math.trunc(Number(u.searchParams.get('limit')||16))));
        const runNow=String(u.searchParams.get('scan')||'')==='1';
        try{
          if(runNow&&typeof coinHunterRadar.scan==='function')await coinHunterRadar.scan(quote);
          const snapshot=coinHunterRadar.snapshot(limit,quote);
          const health=coinHunterRadar.health?.()||{running:false};
          return send(res,200,{...snapshot,monitoring:health,meta:{...(snapshot.meta||{}),live:health.running===true,radar:'COIN_HUNTER_RADAR',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'},scan:{requested:runNow,completed:health.last_scan_at!=null,error:health.last_error||null}});
        }catch(e){
          const snapshot=coinHunterRadar.snapshot?.(limit,quote)||{radar:'COIN_HUNTER_RADAR',radar_name:'🎯 صائد العملات',candidates:[]};
          const health=coinHunterRadar.health?.()||{running:false};
          return send(res,200,{...snapshot,status:'not_ready',error:String(e?.message??e),monitoring:health,scan:{requested:runNow,completed:false,error:String(e?.message??e)},meta:{...(snapshot.meta||{}),live:false,radar:'COIN_HUNTER_RADAR',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
        }
      }
      if(u.pathname==='/api/whale-accumulation-radar'&&req.method==='GET'){
        if(!whaleAccumulationRadar)return send(res,503,{error:'WHALE_ACCUMULATION_RADAR_UNAVAILABLE',radar:'WHALE_ACCUMULATION_RADAR',radar_name:'🐋 تجمع الحيتان',candidates:[],confirmed_count:0,meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
        const limit=Math.max(1,Math.min(50,Math.trunc(Number(u.searchParams.get('limit')||20))));
        const runNow=String(u.searchParams.get('scan')||'')==='1';
        try{
          const before=whaleAccumulationRadar.health?.()||{};
          if(runNow&&before.busy!==true&&typeof whaleAccumulationRadar.tick==='function')await whaleAccumulationRadar.tick();
          const snapshot=whaleAccumulationRadar.snapshot?.(limit)||{radar:'WHALE_ACCUMULATION_RADAR',radar_name:'🐋 تجمع الحيتان',candidates:[],confirmed_count:0};
          const health=whaleAccumulationRadar.health?.()||{running:false};
          const alerts=typeof store.readWhaleAccumulationAlerts==='function'?await store.readWhaleAccumulationAlerts({limit}):[];
          return send(res,200,{...snapshot,alerts,monitoring:health,scan:{requested:runNow,completed:health.last_scan_at!=null,error:health.last_error||null},meta:{...(snapshot.meta||{}),live:health.running===true,radar:'WHALE_ACCUMULATION_RADAR',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
        }catch(e){
          const snapshot=whaleAccumulationRadar.snapshot?.(limit)||{radar:'WHALE_ACCUMULATION_RADAR',radar_name:'🐋 تجمع الحيتان',candidates:[],confirmed_count:0};
          const health=whaleAccumulationRadar.health?.()||{running:false};
          return send(res,200,{...snapshot,status:'not_ready',error:String(e?.message??e),alerts:[],monitoring:health,scan:{requested:runNow,completed:false,error:String(e?.message??e)},meta:{...(snapshot.meta||{}),live:false,radar:'WHALE_ACCUMULATION_RADAR',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
        }
      }
      if(u.pathname==='/api/falcon-eye-radar'&&req.method==='GET'){
        const sinceRaw=Number(u.searchParams.get('since')||0);
        const safeSince=Number.isFinite(sinceRaw)?Math.max(0,sinceRaw):0;
        const limit=Math.max(1,Math.min(50,Math.trunc(Number(u.searchParams.get('limit')||20))));
        const runNow=String(u.searchParams.get('scan')||'').trim()==='1';
        const radarName=RADAR_NAMES.FALCON_EYE_RADAR;
        const readHistory=async()=>{
          if(typeof store?.readFalconEyeAlerts!=='function')return [];
          return await store.readFalconEyeAlerts({sinceMs:safeSince,limit});
        };
        const thresholds={min_score:Number(config.falconEyeRadar?.minScore??88),max_alerts_per_hour:Number(config.falconEyeRadar?.maxAlertsPerHour??3),max_24h_move_pct:8,market:'SPOT',fast_timeframe:'1m',confirmation_timeframe:'5m'};

        // Alert history is useful even if the scanner instance did not start. Do not
        // make a missing scanner hide events already written by the durable store.
        if(!falconEyeRadar){
          let alerts=[];
          let historyError=null;
          try{alerts=await readHistory();}catch(e){historyError=String(e?.message??e);}
          console.warn('[FALCON_EYE_API] scanner instance unavailable; replaying stored history',historyError||'');
          const unavailable={
            radar:'FALCON_EYE_RADAR',radar_name:radarName,candidates:[],alerts,
            monitoring:{running:false,radar:'FALCON_EYE_RADAR',radar_name:radarName,last_error:'FALCON_EYE_RADAR_UNAVAILABLE'},
            scan:{requested:runNow,completed:false,error:'FALCON_EYE_RADAR_UNAVAILABLE'},
            thresholds,algorithms:[],
            meta:{live:false,source:'Durable Falcon Eye alert history',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',closed_candles_only:true}
          };
          if(historyError)unavailable.history_error=historyError;
          return send(res,historyError?503:200,unavailable);
        }

        try{
          let scanError=null;
          const before=falconEyeRadar.health?.()||{};
          if(runNow&&before.busy!==true&&typeof falconEyeRadar.tick==='function'){
            try{await falconEyeRadar.tick();}catch(e){scanError=String(e?.message??e);}
          }
          const health=safeHealth('FALCON_EYE_RADAR',radarName,falconEyeRadar);
          const alerts=await readHistory();
          return send(res,200,{
            radar:'FALCON_EYE_RADAR',
            radar_name:radarName,
            candidates:Array.isArray(health.latest_candidates)?health.latest_candidates.slice(0,limit):[],
            market_movers:Array.isArray(health.latest_movers)?health.latest_movers.slice(0,20):[],
            alerts,
            monitoring:health,
            scan:{requested:runNow,completed:scanError===null&&health.last_scan_at!=null,error:scanError||health.last_error||null},
            thresholds,
            algorithms:health.features||[],
            meta:{live:health.running===true,source:'Binance Public REST + public Futures context',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',closed_candles_only:true}
          });
        }catch(e){
          // Preserve and serve stored detections even when a live scan throws. Include
          // the scan failure explicitly so clients never mistake history for live data.
          const message=String(e?.message??e);
          console.error('[FALCON_EYE_API] request failed:',e?.stack??message);
          let alerts=[];
          let historyError=null;
          try{alerts=await readHistory();}catch(historyFailure){historyError=String(historyFailure?.message??historyFailure);}
          const body={
            radar:'FALCON_EYE_RADAR',radar_name:radarName,candidates:[],market_movers:[],alerts,
            monitoring:safeHealth('FALCON_EYE_RADAR',radarName,falconEyeRadar),
            scan:{requested:runNow,completed:false,error:message},
            thresholds,algorithms:[],
            meta:{live:false,source:'Durable Falcon Eye alert history',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',closed_candles_only:true},
            error:message
          };
          if(historyError)body.history_error=historyError;
          return send(res,historyError?503:200,body);
        }
      }

      if(u.pathname==='/api/early-expansion-radar'&&req.method==='GET'){
        if(!earlyExpansionRadar)return send(res,503,{error:'EARLY_EXPANSION_RADAR_UNAVAILABLE',radar:'EARLY_EXPANSION_RADAR',radar_name:'Radar 8 — البرق',candidates:[],meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
        const quote=String(u.searchParams.get('quote')||config.earlyExpansionRadar?.quote||'USDT').trim().toUpperCase();
        const limit=Math.max(1,Math.min(100,Math.trunc(Number(u.searchParams.get('limit')||100))));
        const runNow=String(u.searchParams.get('scan')||'')==='1';
        try{
          let before=earlyExpansionRadar.health?.()||{};
          if(runNow&&before.running!==true){
            const stagingBlocked=String(config.environment||'').toLowerCase()==='staging'&&config.radarControl?.autostart!==true;
            const explicitlyDisabled=config.radarControl?.autostart===false;
            if(stagingBlocked||explicitlyDisabled||typeof earlyExpansionRadar.start!=='function'){
              const reason=stagingBlocked?'RADAR8_AUTOSTART_DISABLED_IN_STAGING':
                explicitlyDisabled?'RADAR8_AUTOSTART_EXPLICITLY_DISABLED':'RADAR8_MONITOR_NOT_RUNNING';
              return send(res,503,{
                schema_version:'RADAR8_V2',radar:'EARLY_EXPANSION_RADAR',radar_name:'Radar 8 — البرق',
                error:reason,source:'Binance Public REST',candidates:[],
                monitoring:before,scan:{requested:true,completed:false,error:reason},
                meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}
              });
            }
            try{earlyExpansionRadar.start();}
            catch(startError){
              const reason='RADAR8_START_FAILED:'+String(startError?.message??startError).slice(0,120);
              return send(res,503,{schema_version:'RADAR8_V2',radar:'EARLY_EXPANSION_RADAR',
                error:reason,source:'Binance Public REST',candidates:[],monitoring:before,
                scan:{requested:true,completed:false,error:reason},
                meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
            }
            before=earlyExpansionRadar.health?.()||{};
            if(before.running!==true){
              const reason='RADAR8_START_DID_NOT_ACTIVATE';
              return send(res,503,{schema_version:'RADAR8_V2',radar:'EARLY_EXPANSION_RADAR',
                error:reason,source:'Binance Public REST',candidates:[],monitoring:before,
                scan:{requested:true,completed:false,error:reason},
                meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
            }
          }
          if(runNow){
            // Release probes must not hold one ingress request open for a full market
            // scan. DHDTech ingress can return 504 while the Node worker is still
            // processing, leaving the caller unable to distinguish a started scan
            // from an empty/stale snapshot. The explicit background=1 contract queues
            // exactly one tick and returns 202 immediately; later GETs read health.
            if(String(u.searchParams.get('background')||'')==='1'){
              const current=earlyExpansionRadar.health?.()||{};
              if(current.running!==true||typeof earlyExpansionRadar.tick!=='function'){
                const reason=current.running!==true?'RADAR8_MONITOR_NOT_RUNNING':'RADAR8_TICK_UNAVAILABLE';
                const snapshot=earlyExpansionRadar.snapshot?.(limit,quote)||{schema_version:'RADAR8_V2',radar:'EARLY_EXPANSION_RADAR',radar_name:'Radar 8 — البرق',candidates:[]};
                return send(res,503,{...snapshot,status:'not_ready',error:reason,monitoring:current,
                  scan:{requested:true,completed:false,last_completed_at:current.last_scan_completed_at??null,error:reason},
                  meta:{...(snapshot.meta||{}),live:false,radar:'EARLY_EXPANSION_RADAR',
                    paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
              }
              let queued=false;
              if(current.busy!==true){
                queued=true;
                setImmediate(()=>{
                  try{
                    const pending=earlyExpansionRadar.tick();
                    Promise.resolve(pending).catch(error=>{
                      try{earlyExpansionRadar.noteError?.(error,'api-background-scan');}catch{}
                    });
                  }catch(error){
                    try{earlyExpansionRadar.noteError?.(error,'api-background-scan');}catch{}
                  }
                });
              }
              const snapshot=earlyExpansionRadar.snapshot?.(limit,quote)||{schema_version:'RADAR8_V2',radar:'EARLY_EXPANSION_RADAR',radar_name:'Radar 8 — البرق',candidates:[]};
              return send(res,202,{...snapshot,status:'warming',monitoring:current,
                scan:{requested:true,completed:false,last_completed_at:current.last_scan_completed_at??null,
                  error:queued?'SCAN_STARTED':'SCAN_IN_PROGRESS'},
                meta:{...(snapshot.meta||{}),live:true,radar:'EARLY_EXPANSION_RADAR',
                  paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
            }
            const requestStartedAt=Date.now();
            const priorCompletedAt=Number(before.last_scan_completed_at)||0;
            const configuredScanTimeout=Math.max(1000,Math.trunc(Number(config.earlyExpansionRadar?.scanTimeoutMs)||90000));
            const waitBudgetMs=Math.min(110000,Math.max(5000,configuredScanTimeout+5000));
            const waitForActiveScan=async baseline=>{
              const deadline=Date.now()+waitBudgetMs;
              let current=earlyExpansionRadar.health?.()||{};
              while(Date.now()<deadline){
                const completedAt=Number(current.last_scan_completed_at)||0;
                if(completedAt>baseline&&current.last_error==null)return current;
                if(current.busy!==true)return current;
                await new Promise(resolve=>setTimeout(resolve,250));
                current=earlyExpansionRadar.health?.()||{};
              }
              return current;
            };
            let current=before;
            let completedForRequest=false;
            if(current.busy===true){
              current=await waitForActiveScan(priorCompletedAt);
              const completedAt=Number(current.last_scan_completed_at)||0;
              completedForRequest=completedAt>priorCompletedAt&&current.last_error==null;
            }
            if(!completedForRequest&&current.busy!==true&&typeof earlyExpansionRadar.tick==='function'){
              const tickResult=await earlyExpansionRadar.tick();
              current=earlyExpansionRadar.health?.()||{};
              if(tickResult!==true&&current.busy===true){
                current=await waitForActiveScan(priorCompletedAt);
              }
              const completedAt=Number(current.last_scan_completed_at)||0;
              completedForRequest=completedAt>priorCompletedAt&&completedAt<=Date.now()+5000&&
                Date.now()-completedAt<=waitBudgetMs&&current.last_error==null&&current.running===true;
            }
            if(!completedForRequest){
              const reason=String(current.last_error||
                (current.busy===true?'RADAR8_SCAN_BUSY_TIMEOUT':
                  current.running!==true?'RADAR8_MONITOR_NOT_RUNNING':'RADAR8_SCAN_NOT_COMPLETED'));
              const snapshot=earlyExpansionRadar.snapshot?.(limit,quote)||{schema_version:'RADAR8_V2',radar:'EARLY_EXPANSION_RADAR',radar_name:'Radar 8 — البرق',candidates:[]};
              return send(res,503,{...snapshot,status:'not_ready',error:reason,monitoring:current,
                scan:{requested:true,completed:false,last_completed_at:current.last_scan_completed_at??null,error:reason,
                  wait_duration_ms:Math.max(0,Date.now()-requestStartedAt)},
                meta:{...(snapshot.meta||{}),live:current.running===true,radar:'EARLY_EXPANSION_RADAR',
                  paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
            }
            before=current;
          }
          const snapshot=earlyExpansionRadar.snapshot?.(limit,quote)||{schema_version:'RADAR8_V2',radar:'EARLY_EXPANSION_RADAR',radar_name:'Radar 8 — البرق',candidates:[]};
          const health=earlyExpansionRadar.health?.()||{running:false};
          return send(res,200,{...snapshot,monitoring:health,scan:{requested:runNow,completed:health.last_scan_completed_at!=null,last_completed_at:health.last_scan_completed_at,error:health.last_error||null},meta:{...(snapshot.meta||{}),live:health.running===true,radar:'EARLY_EXPANSION_RADAR',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',source:'Binance Public REST'}});
        }catch(e){
          const snapshot=earlyExpansionRadar.snapshot?.(limit,quote)||{schema_version:'RADAR8_V2',radar:'EARLY_EXPANSION_RADAR',radar_name:'Radar 8 — البرق',candidates:[]};
          const health=earlyExpansionRadar.health?.()||{running:false};
          return send(res,200,{...snapshot,status:'not_ready',error:String(e?.message??e),monitoring:health,scan:{requested:runNow,completed:false,error:String(e?.message??e)},meta:{...(snapshot.meta||{}),live:false,radar:'EARLY_EXPANSION_RADAR',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
        }
      }
      if(u.pathname==='/api/analyst-review-queue'&&req.method==='GET'){
        if(!multiAnalystRadar)return send(res,503,{
          error:'MULTI_ANALYST_UNAVAILABLE',
          queue:{pending_count:0},
          latest_assessments:[],
          meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}
        });
        const limit=Math.max(1,Math.min(100,Math.trunc(Number(u.searchParams.get('limit')||40))));
        const rawSymbols=String(u.searchParams.get('symbols')||'');
        const symbols=[...new Set(rawSymbols.split(',').map(x=>x.trim().toUpperCase())
          .filter(x=>/^[A-Z0-9]{2,30}$/.test(x)))].slice(0,30);
        const queue=typeof multiAnalystRadar.radarReviewQueueSnapshot==='function'
          ?multiAnalystRadar.radarReviewQueueSnapshot():{pending_count:0};
        const assessments=typeof multiAnalystRadar.latestAssessments==='function'
          ?multiAnalystRadar.latestAssessments({limit,symbols}):[];
        const health=typeof multiAnalystRadar.health==='function'?multiAnalystRadar.health():null;
        return send(res,200,{
          radar:'MULTI_ANALYST_REVIEW_QUEUE',
          as_of:new Date().toISOString(),
          queue,
          latest_assessments:assessments,
          execution_model:{analyst_count:20,specialist_count:19,final_analyst_count:1,
            independent_generative_models:0,method:'DETERMINISTIC_SPECIALIST_RULES_PLUS_FINAL_CONSENSUS'},
          monitoring:health,
          meta:{live:assessments.some(x=>x.data_valid===true&&x.fresh===true),mode:'NON_BLOCKING_REVIEW_ONLY',
            paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',
            note:'Queued radar alerts are prioritized during the next bounded analyst scan; original radar notifications are not delayed or suppressed.'}
        });
      }
      if(u.pathname==='/api/multi-analyst'&&req.method==='GET'){
        if(!multiAnalystRadar)return send(res,503,{error:'MULTI_ANALYST_UNAVAILABLE',candidates:[],meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'MULTI_ANALYST'}});
        const quote=String(u.searchParams.get('quote')||config.multiAnalyst?.quote||'USDT').trim().toUpperCase();
        const limit=Math.max(1,Math.min(15,Math.trunc(Number(u.searchParams.get('limit')||config.multiAnalyst?.returnLimit||10))));
        const runNow=String(u.searchParams.get('scan')||'').trim()==='1';
        const rawRequestId=String(u.searchParams.get('_ts')||'').trim();
        const requestId=/^[A-Za-z0-9_-]{1,64}$/.test(rawRequestId)?rawRequestId:null;
        const backgroundRequested=String(u.searchParams.get('background')||'')==='1';
        const progressRequested=String(u.searchParams.get('progress')||'')==='1';
        const summaryRequested=String(u.searchParams.get('summary')||'')==='1';
        try{
          if(backgroundRequested){
            if(multiAnalystRadar.busy){
              return send(res,202,multiAnalystWarmingBody({quote,requestId,reason:'SCAN_IN_PROGRESS'}));
            }
            try{
              const scanFlight=multiAnalystRadar.scan({quote,limit,forceRefresh:true,requestId});
              Promise.resolve(scanFlight).catch(error=>{
                const message=recordMultiAnalystApiFailure(error);
                console.error('[MULTI_ANALYST_API] background forced scan failed:',message);
              });
              return send(res,202,multiAnalystWarmingBody({quote,requestId,reason:'SCAN_STARTED'}));
            }catch(error){
              const message=recordMultiAnalystApiFailure(error);
              return send(res,200,multiAnalystFailureBody({quote,requestId,error:message}));
            }
          }
          if(progressRequested){
            if(multiAnalystRadar.busy){
              return send(res,202,multiAnalystWarmingBody({quote,requestId,reason:'SCAN_IN_PROGRESS'}));
            }
            const monitor=multiAnalystMonitoringSnapshot();
            // A failed exact request must be reported even when an older successful
            // snapshot remains cached. Never launch a replacement forced scan from
            // every progress poll after the original request has already failed.
            if(requestId&&monitor.last_request_id===requestId&&monitor.last_request_status==='FAILED'){
              return send(res,200,multiAnalystFailureBody({
                quote,requestId,error:monitor.last_request_error||monitor.last_error||'MULTI_ANALYST_SCAN_FAILED'
              }));
            }
            const completedSnapshot=multiAnalystRadar.getCached({quote});
            if(completedSnapshot){
              const forced=u.searchParams.get('scan')==='1';
              const cachedRequestId=String(completedSnapshot.meta?.request_id||'');
              // A live-acceptance poll may arrive just after an unrelated periodic
              // scan finishes. Never relabel that older snapshot as the requested
              // forced scan: request IDs must match or we launch the exact scan now.
              if(forced&&requestId&&cachedRequestId!==requestId){
                try{
                  const scanFlight=multiAnalystRadar.scan({quote,limit,forceRefresh:true,requestId});
                  Promise.resolve(scanFlight).catch(error=>{
                    const message=recordMultiAnalystApiFailure(error);
                    console.error('[MULTI_ANALYST_API] request-matched forced scan failed:',message);
                  });
                  return send(res,202,multiAnalystWarmingBody({quote,requestId,reason:'SCAN_STARTED'}));
                }catch(error){
                  const message=recordMultiAnalystApiFailure(error);
                  return send(res,200,multiAnalystFailureBody({quote,requestId,error:message}));
                }
              }
              const completedScan={requested:forced,completed:true,error:null,request_id:requestId};
              const completedMeta={...(completedSnapshot.meta||{}),analysis_mode:forced?'FORCED_SCAN':'CACHE',
                force_refresh_requested:forced,request_id:requestId,served_from_cache_while_scan:false};
              const monitoring=multiAnalystMonitoringSnapshot();
              if(summaryRequested){
                const snapshotUniverse=completedSnapshot.universe||{},snapshotDiagnostics=completedSnapshot.diagnostics||{};
                return send(res,200,{
                  status:'ready',radar:'MULTI_ANALYST',as_of:completedSnapshot.as_of||new Date().toISOString(),
                  source:completedSnapshot.source||'Binance Public REST',universe:snapshotUniverse,
                  summary:completedSnapshot.summary||{},
                  diagnostics:{duration_ms:Number(snapshotDiagnostics.duration_ms)||0,
                    attempted_analyses:Number(snapshotDiagnostics.attempted_analyses)||0,
                    successful_analyses:Number(snapshotDiagnostics.successful_analyses)||0,
                    fully_analysed_symbols:Number(snapshotDiagnostics.fully_analysed_symbols)||0,
                    analysts_per_fully_analysed_symbol:Number(snapshotDiagnostics.analysts_per_fully_analysed_symbol)||0,
                    gate_rejected:Number(snapshotDiagnostics.gate_rejected)||0,
                    failed_analyses:Number(snapshotDiagnostics.failed_analyses)||0,
                    scan_failure_count:Number(snapshotDiagnostics.scan_failure_count)||0,
                    last_scan_error:snapshotDiagnostics.last_scan_error||null},
                  result_counts:{
                    candidates:Array.isArray(completedSnapshot.candidates)?completedSnapshot.candidates.length:0,
                    watchlist:Array.isArray(completedSnapshot.watchlist)?completedSnapshot.watchlist.length:0,
                    lab_results:Array.isArray(completedSnapshot.lab_results)?completedSnapshot.lab_results.length:0},
                  scan:completedScan,monitoring,
                  meta:{...completedMeta,analyst_count:Number(completedMeta.analyst_count)||20,
                    specialist_count:Number(completedMeta.specialist_count)||19}
                });
              }
              return send(res,200,{...completedSnapshot,radar:'MULTI_ANALYST',scan:completedScan,monitoring,meta:completedMeta});
            }
            if(monitor.last_error&&!monitor.last_scan_successful&&!requestId){
              return send(res,200,multiAnalystFailureBody({quote,requestId,error:monitor.last_error}));
            }
            try{
              const scanFlight=multiAnalystRadar.scan({quote,limit,forceRefresh:false,requestId});
              Promise.resolve(scanFlight).catch(error=>{
                const message=recordMultiAnalystApiFailure(error);
                console.error('[MULTI_ANALYST_API] background progress scan failed:',message);
              });
              return send(res,202,multiAnalystWarmingBody({quote,requestId,reason:'SCAN_STARTED'}));
            }catch(error){
              const message=recordMultiAnalystApiFailure(error);
              return send(res,200,multiAnalystFailureBody({quote,requestId,error:message}));
            }
          }
          let snapshot=multiAnalystRadar.getCached({quote});
          if(runNow){
            snapshot=await multiAnalystRadar.scan({quote,limit,forceRefresh:true,requestId});
            return send(res,200,{...snapshot,radar:'MULTI_ANALYST',
              scan:{requested:true,completed:true,error:null,request_id:requestId},
              monitoring:multiAnalystMonitoringSnapshot(),
              meta:{...(snapshot.meta||{}),analysis_mode:'FORCED_SCAN',force_refresh_requested:true,request_id:requestId,served_from_cache_while_scan:false}});
          }
          if(snapshot){
            return send(res,200,{...snapshot,radar:'MULTI_ANALYST',
              scan:{requested:false,completed:true,error:null,request_id:requestId},
              monitoring:multiAnalystMonitoringSnapshot(),
              meta:{...(snapshot.meta||{}),analysis_mode:'CACHE',request_id:requestId,force_refresh_requested:false,served_from_cache_while_scan:false}});
          }

          // A cold-cache request must not hold the Android app's HTTP call open for
          // a complete 19-specialist scan. Start at most one background scan, return
          // an explicit empty WARMING response, and let normal polling retrieve the
          // completed snapshot. No stale candidate is represented as live data.
          let warmingReason='SCAN_IN_PROGRESS';
          if(!multiAnalystRadar.busy){
            try{
              const scanFlight=multiAnalystRadar.scan({quote,limit,forceRefresh:false,requestId});
              if(scanFlight&&typeof scanFlight.catch==='function'){
                scanFlight.catch(error=>{
                  const message=recordMultiAnalystApiFailure(error);
                  console.error('[MULTI_ANALYST_API] background scan failed:',message);
                });
              }
              warmingReason='SCAN_STARTED';
            }catch(error){
              warmingReason='SCAN_START_FAILED';
              const message=recordMultiAnalystApiFailure(error);
              console.error('[MULTI_ANALYST_API] unable to start background scan:',message);
            }
          }

          let reviewQueue={pending_count:0};
          try{
            if(typeof multiAnalystRadar.radarReviewQueueSnapshot==='function'){
              reviewQueue=multiAnalystRadar.radarReviewQueueSnapshot();
            }
          }catch{}
          const monitoring=multiAnalystMonitoringSnapshot();
          return send(res,200,{
            status:'warming',
            radar:'MULTI_ANALYST',
            as_of:new Date().toISOString(),
            source:'Binance Public REST',
            universe:{
              quote,eligible_spot_symbols:0,discovery_pool:0,deep_scan_pool:0,scanned:0,returned:0,
              min_quote_volume_24h:Number(multiAnalystRadar.config?.minQuoteVolume24h)||300000,
              universe_refreshed_at:null,
              universe_refresh_interval_ms:Math.max(60000,Number(multiAnalystRadar.config?.universeRefreshMs)||1800000),
              surge_lane_candidates:0
            },
            market_context:{regime:'UNKNOWN',median_24h_change_pct:null,positive_breadth_pct:null},
            summary:{strong_candidates:0,candidates:0,qualified:0,watch:0,rejected:0},
            candidates:[],
            watchlist:[],
            pipeline:['Broad Discovery','Early-Opportunity Gate','Data Gate','19 Specialist Analysts','Chief Analyst','Sniper Freshness Gate'],
            diagnostics:{
              duration_ms:0,
              deep_concurrency:Math.max(1,Number(multiAnalystRadar.config?.deepConcurrency)||3),
              deep_klines:Math.max(1,Number(multiAnalystRadar.config?.deepKlines)||220),
              attempted_analyses:0,successful_analyses:0,gate_rejected:0,failed_analyses:0,scan_errors:[],
              scan_failure_count:monitoring.last_error?1:0,last_scan_error:monitoring.last_error,
              radar_review_queue:reviewQueue
            },
            monitoring,
            scan:{requested:false,completed:false,error:warmingReason,last_error:monitoring.last_error,request_id:requestId},
            meta:{
              live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',
              radar:'MULTI_ANALYST',analyst_count:20,specialist_count:19,engine_revision:'ELITE_SNIPER_V1',
              analysis_mode:'WARMING',force_refresh_requested:false,request_id:requestId,
              served_from_cache_while_scan:false,analyst_readiness:'WARMING'
            }
          });
        }catch(e){
          const cached=multiAnalystRadar.getCached({quote})||null;
          const errorMessage=recordMultiAnalystApiFailure(e);
          const previousDiagnostics=cached?.diagnostics&&typeof cached.diagnostics==='object'?cached.diagnostics:{};
          const previousScanErrors=Array.isArray(previousDiagnostics.scan_errors)?previousDiagnostics.scan_errors:[];
          return send(res,200,{
            ...(cached||{}),status:'not_ready',
            candidates:Array.isArray(cached?.candidates)?cached.candidates:[],
            watchlist:Array.isArray(cached?.watchlist)?cached.watchlist:[],
            lab_results:Array.isArray(cached?.lab_results)?cached.lab_results:[],
            diagnostics:{
              ...previousDiagnostics,
              scan_failure_count:Math.max(0,Number(previousDiagnostics.scan_failure_count)||0)+1,
              last_scan_error:errorMessage,
              scan_errors:[...previousScanErrors.slice(-9),{stage:'MULTI_ANALYST_SCAN',error:errorMessage}]
            },
            monitoring:multiAnalystMonitoringSnapshot(),
            error:errorMessage,
            scan:{requested:runNow,completed:false,error:errorMessage,last_error:errorMessage,request_id:requestId},
            meta:{...(cached?.meta||{}),live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'MULTI_ANALYST',analysis_mode:'SCAN_FAILED',request_id:requestId,force_refresh_requested:runNow}
          });
        }
      }
      if(u.pathname==='/api/early-mover-case-study'&&req.method==='GET'){
        const denied={paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'};
        if(!marketRadarRestClient||typeof marketRadarRestClient.klines!=='function')
          return send(res,503,{error:'CASE_STUDY_MARKET_DATA_CLIENT_UNAVAILABLE',...denied});
        if(!rateOk('early-mover-case-study|'+(req.socket.remoteAddress||'unknown'),4))
          return send(res,429,{error:'CASE_STUDY_RATE_LIMITED',retry_after_seconds:60,...denied});
        const defaults=['HUMAUSDT','SYNUSDT','REZUSDT','ANIMEUSDT','PARTIUSDT','HAEDALUSDT'];
        const symbolsRaw=String(u.searchParams.get('symbols')||defaults.join(','));
        const symbols=[...new Set(symbolsRaw.split(',').map(x=>x.trim().toUpperCase()).filter(Boolean))];
        if(!symbols.length||symbols.length>16||symbols.some(x=>!/^[A-Z0-9]{2,20}USDT$/.test(x)))
          return send(res,400,{error:'INVALID_SYMBOLS',message:'Use 1-16 Binance Spot USDT symbols separated by commas.',...denied});
        const thresholdPct=Number(u.searchParams.get('threshold_pct')||5);
        const windowHours=Number(u.searchParams.get('window_hours')||24);
        const leadMinutes=Number(u.searchParams.get('lead_minutes')||60);
        if(!Number.isFinite(thresholdPct)||thresholdPct<1||thresholdPct>30||
           !Number.isFinite(windowHours)||windowHours<6||windowHours>48||
           !Number.isFinite(leadMinutes)||leadMinutes<15||leadMinutes>240)
          return send(res,400,{error:'INVALID_CASE_STUDY_OPTIONS',accepted:{threshold_pct:'1..30',window_hours:'6..48',lead_minutes:'15..240'},...denied});
        const wallClockNow=Date.now();
        const asOfRaw=String(u.searchParams.get('as_of')||'').trim();
        let asOf=wallClockNow;
        if(asOfRaw){
          if(/^\\d{13}$/.test(asOfRaw))asOf=Number(asOfRaw);
          else if(/^\\d{10}$/.test(asOfRaw))asOf=Number(asOfRaw)*1000;
          else asOf=Date.parse(asOfRaw);
          if(!Number.isFinite(asOf)||asOf<=0||asOf>wallClockNow){
            return send(res,400,{error:'INVALID_AS_OF_TIMESTAMP',
              message:'as_of must be a past ISO-8601 timestamp with timezone, Unix seconds, or Unix milliseconds.',
              ...denied});
          }
        }
        let benchmarkCandles=[];
        let benchmarkStatus='UNAVAILABLE';
        try{
          const benchmark=await marketRadarRestClient.klines('BTCUSDT','5m',{limit:1000,endTime:asOf});
          benchmarkCandles=Array.isArray(benchmark?.candles)?benchmark.candles:[];
          benchmarkStatus=benchmarkCandles.length?'AVAILABLE':'NO_CANDLES';
        }catch(error){
          benchmarkStatus='UNAVAILABLE';
        }
        const results=await Promise.all(symbols.map(async symbol=>{
          try{
            const response=await marketRadarRestClient.klines(symbol,'5m',{limit:1000,endTime:asOf});
            const candles=Array.isArray(response?.candles)?response.candles:[];
            return buildEarlyMoverCaseStudy(symbol,candles,{
              now:asOf,benchmarkCandles,thresholdPct,windowHours,leadMinutes
            });
          }catch(error){
            return {symbol,status:'MARKET_DATA_FETCH_FAILED',
              error:String(error?.message??error??'MARKET_DATA_FETCH_FAILED').slice(0,180),
              source:'BINANCE_SPOT_PUBLIC_REST',no_future_data_used:true};
          }
        }));
        return send(res,200,{
          report:'RADARX_EARLY_MOVER_CASE_STUDY_V1',
          as_of:new Date(asOf).toISOString(),
          source:'BINANCE_SPOT_PUBLIC_REST',
          interval:'5m',
          threshold_measure:'TRAILING_24H_CLOSE_TO_CLOSE_RETURN',
          options:{symbols,threshold_pct:thresholdPct,window_hours:windowHours,lead_minutes:leadMinutes},
          benchmark:{symbol:'BTCUSDT',status:benchmarkStatus},
          results,
          policy:{...denied,closed_candles_only:true,real_orders:false},
          limitations:[
            'Historical feature values come from retained Binance Spot closed five-minute candles only.',
            'Historical order-book depth and spread are not available from klines and remain unknown.',
            'This endpoint is retrospective evidence, not a promise of future rises and not a trading instruction.',
            'An old rise is not evidence that RadarX had the necessary data or actually generated a candidate at that time.'
          ]
        });
      }
      if(u.pathname==='/api/pre-move-radar-status'&&req.method==='GET'){
        return send(res,200,{...preMoveBackgroundWorkerSnapshot(),as_of:new Date().toISOString(),
          notification_transport:await notificationTransportSnapshot(),
          last_background_scan:preMoveBackgroundWorkerState.last_summary});
      }
      if(u.pathname==='/api/pre-move-radar'&&req.method==='GET'){
        if(!preMoveRadarScanner){
          console.error?.('[PRE_MOVE_RADAR_DEPENDENCY_MISSING] '+JSON.stringify({
            dedicated_rest:Boolean(marketRadarRest),monitor_rest:Boolean(monitor?.rest),
            early_expansion_rest:Boolean(earlyExpansionRadar?.rest),move_radar_rest:Boolean(moveSentinel?.rest),
            strong_move_rest:Boolean(strongMoveRadar?.rest)
          }));
          return send(res,503,{error:'PRE_MOVE_RADAR_UNAVAILABLE',reason:'MARKET_DATA_CLIENT_NOT_INITIALIZED',
            meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'PRE_MOVE'},
            source:'Binance Public REST',candidates:[]});
        }
        const quote=String(u.searchParams.get('quote')||'USDT').trim().toUpperCase();
        const rawLimit=Number(u.searchParams.get('limit')||30);
        if(!/^[A-Z]{2,10}$/.test(quote))return send(res,400,{error:'INVALID_QUOTE',source:'Binance Public REST',candidates:[],meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'PRE_MOVE'}});
        if(!Number.isInteger(rawLimit)||rawLimit<10||rawLimit>50)return send(res,400,{error:'INVALID_LIMIT',source:'Binance Public REST',candidates:[],meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'PRE_MOVE'}});
        const limit=rawLimit;
        const key=quote+':'+limit;
        const now=Date.now();
        const force=u.searchParams.get('scan')==='1';
        const cached=preMoveRadarResponseCache.get(key);
        const ageMs=cached?Math.max(0,now-cached.savedAt):null;
        if(preMoveRadarRefreshFlights.has(key)){
          return send(res,200,preMoveRadarPendingBody(quote,limit,key,'SCAN_IN_PROGRESS',ageMs));
        }
        if(!force&&cached&&ageMs<=preMoveRadarCacheTtlMs){
          return send(res,200,{
            ...cached.snapshot,status:'ready',
            meta:{...cached.snapshot.meta,live:true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',
              response_cache:{mode:'HIT',age_ms:ageMs,fresh_ttl_ms:preMoveRadarCacheTtlMs}}
          });
        }
        if(Number(preMoveRadarRefreshRetryAfter.get(key)||0)>now){
          return send(res,200,preMoveRadarPendingBody(quote,limit,key,'RETRY_COOLDOWN',ageMs));
        }
        const refresh=refreshPreMoveRadarSnapshot(key,quote,limit);
        if(refresh)refresh.catch(()=>{});
        return send(res,200,preMoveRadarPendingBody(quote,limit,key,'SCAN_IN_PROGRESS',ageMs));
      }
      if(u.pathname==='/api/market-radar'&&req.method==='GET'){
        if(!marketRadar)return send(res,503,{error:'MARKET_RADAR_UNAVAILABLE'});
        const quote=String(u.searchParams.get('quote')||'USDT').trim().toUpperCase();
        const rawLimit=Number(u.searchParams.get('limit')||20);
        const limit=Number.isFinite(rawLimit)?Math.max(1,Math.min(50,Math.trunc(rawLimit))):20;
        if(!/^[A-Z]{2,10}$/.test(quote))return send(res,400,{error:'INVALID_QUOTE',source:'Binance Public REST',candidates:[],meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
        const key=quote+':'+limit;
        const now=Date.now();
        const cached=marketRadarResponseCache.get(key);
        const ageMs=cached?Math.max(0,now-cached.savedAt):null;
        if(cached&&ageMs<=marketRadarCacheTtlMs){
          return send(res,200,marketRadarCachedSnapshot(cached.snapshot,'HIT',ageMs));
        }
        if(cached&&ageMs<=marketRadarCacheMaxStaleMs){
          if(!marketRadarRefreshFlights.has(key)&&Number(marketRadarRefreshRetryAfter.get(key)||0)<=now){
            const refresh=refreshMarketRadarSnapshot(key,quote,limit);
            if(refresh)refresh.catch(()=>{});
          }
          return send(res,200,marketRadarCachedSnapshot(cached.snapshot,'STALE_WHILE_REVALIDATING',ageMs));
        }
        if(marketRadarRefreshFlights.has(key)){
          return send(res,200,marketRadarRefreshPendingBody(quote,limit,'SCAN_IN_PROGRESS',ageMs));
        }
        if(Number(marketRadarRefreshRetryAfter.get(key)||0)>now){
          return send(res,200,marketRadarRefreshPendingBody(quote,limit,'RETRY_COOLDOWN',ageMs));
        }
        const refresh=refreshMarketRadarSnapshot(key,quote,limit);
        if(refresh)refresh.catch(()=>{});
        return send(res,200,marketRadarRefreshPendingBody(quote,limit,'SCAN_IN_PROGRESS',ageMs));
      }
      if(u.pathname==='/api/symbol-deep-scan'&&req.method==='GET'){
        if(!deepSymbolScanner)return send(res,503,{error:'SYMBOL_DEEP_SCAN_UNAVAILABLE'});
        const rawSymbol=String(u.searchParams.get('symbol')||'').trim().toUpperCase();
        try{
          const symbol=normalizeDeepScanSymbol(rawSymbol,config.symbolDeepScan?.quote||'USDT');
          const result=await deepSymbolScanner.scan(symbol);
          return send(res,200,result);
        }catch(e){
          const m=String(e?.message??e);
          const status=/INVALID_SYMBOL|INVALID_QUOTE/.test(m)?400:/INSUFFICIENT_CLOSED_CANDLES|BINANCE_|HTTP_(?:418|429|451|500|502|503|504)|TIMEOUT|RATE_LIMIT|REST_REQUEST|NETWORK|FETCH|ECONN|ENOTFOUND|ETIMEDOUT|ABORT/i.test(m)?503:500;
          return send(res,status,{
            status:'not_ready',
            code:status===503?'BINANCE_TEMPORARY_UNAVAILABLE':'SYMBOL_DEEP_SCAN_FAILED',
            symbol:rawSymbol||null,
            meta:{live:false,source:'Binance Public REST',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'},
            paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',
            error:m
          });
        }
      }
      if(u.pathname==='/api/king'&&req.method==='GET'){
        const rawSymbol=String(u.searchParams.get('symbol')||'').trim().toUpperCase();
        if(!/^[A-Z0-9]{5,20}$/.test(rawSymbol))return send(res,400,{error:'INVALID_SYMBOL',engine:'KING_INTELLIGENCE',engine_name:'👑 الكنق'});
        const deepRequested=String(u.searchParams.get('deep')??'1')!=='0';
        try{
          const all=[];
          for(const entry of Object.values(radarEntries)){
            if(typeof store?.[entry.read]!=='function')continue;
            const rows=await store[entry.read]({sinceMs:Date.now()-90*60*1000,limit:20});
            for(const row of rows)all.push(decorateRadarAlert(row,entry.name));
          }
          const professorAlerts=all.filter(x=>String(x?.radar||'').toUpperCase()==='PROFESSOR_RADAR'&&alertSymbolSafe(x)===rawSymbol);
          let deepScan=null;
          if(deepRequested){
            if(!deepSymbolScanner)return send(res,503,{error:'KING_DEEP_SCAN_UNAVAILABLE',status:'not_ready',symbol:rawSymbol,meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
            deepScan=await deepSymbolScanner.scan(rawSymbol);
          }
          const verdict=buildKingVerdict({symbol:rawSymbol,alerts:all,deepScan,professorAlerts,now:Date.now()});
          return send(res,200,{...verdict,meta:{live:true,deep_scan_requested:deepRequested,source:'RadarX evidence + Binance Public REST',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
        }catch(e){
          const m=String(e?.message??e);
          const status=/INVALID_SYMBOL|INVALID_QUOTE/.test(m)?400:/BINANCE_|HTTP_(?:418|429|451|500|502|503|504)|TIMEOUT|NETWORK|FETCH|ECONN|ENOTFOUND|ETIMEDOUT|ABORT/i.test(m)?503:500;
          return send(res,status,{status:'not_ready',engine:'KING_INTELLIGENCE',engine_name:'👑 الكنق',symbol:rawSymbol,error:m,data_policy:{spot_only:true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',closed_candles_only:true,no_synthetic_prices:true}});
        }
      }
      if(u.pathname==='/api/king-market'&&req.method==='GET'){
        const limit=Math.max(1,Math.min(10,Math.trunc(Number(u.searchParams.get('limit')||5))));
        const deepRequested=String(u.searchParams.get('deep')||'0')==='1';
        try{
          const all=[];
          for(const entry of Object.values(radarEntries)){
            if(typeof store?.[entry.read]!=='function')continue;
            const rows=await store[entry.read]({sinceMs:Date.now()-60*60*1000,limit:30});
            for(const row of rows)all.push(decorateRadarAlert(row,entry.name));
          }
          let candidates=rankKingMarket({alerts:all,limit:Math.max(limit,3),now:Date.now()});
          const deepBySymbol={};
          if(deepRequested&&deepSymbolScanner){
            for(const row of candidates.slice(0,Math.min(3,candidates.length))){
              try{deepBySymbol[row.symbol]=await deepSymbolScanner.scan(row.symbol);}catch{}
            }
            candidates=rankKingMarket({alerts:all,deepBySymbol,limit,now:Date.now()});
          }else candidates=candidates.slice(0,limit);
          return send(res,200,{engine:'KING_INTELLIGENCE',engine_name:'👑 الكنق',candidates,meta:{live:true,deep_scan_requested:deepRequested,deep_scan_cap:deepRequested?Math.min(3,candidates.length):0,source:'RadarX evidence',paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
        }catch(e){
          return send(res,503,{status:'not_ready',engine:'KING_INTELLIGENCE',engine_name:'👑 الكنق',candidates:[],error:String(e?.message??e),meta:{live:false,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}});
        }
      }
      if(u.pathname==='/api/signal'&&req.method==='GET'){
        const rawSymbol=String(u.searchParams.get('symbol')||'').trim().toUpperCase();
        if(!PUBLIC_SIGNAL_SYMBOL_RE.test(rawSymbol))return send(res,400,{status:'bad_request',symbol:rawSymbol||null,meta:publicSignalMeta({live:false,source:'Binance Public REST',asOfMs:null,now:Date.now(),maxFreshnessMs:DEFAULT_SIGNAL_FRESHNESS_MS}),signal:emptyPublicSignal(rawSymbol||null,{source:'Binance Public REST',dataValid:false,lastError:'INVALID_SYMBOL'}),paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',error:'INVALID_SYMBOL'});
        const now=Date.now();
        try{
          const snapshot=typeof store.getSignalSnapshot==='function'?await store.getSignalSnapshot(rawSymbol):null;
          if(!snapshot)return send(res,503,{status:'unavailable',symbol:rawSymbol,meta:publicSignalMeta({live:false,source:'Binance Public REST',asOfMs:null,now,maxFreshnessMs:DEFAULT_SIGNAL_FRESHNESS_MS}),signal:emptyPublicSignal(rawSymbol,{source:'Binance Public REST',dataValid:false,lastError:'DATA_UNAVAILABLE'}),paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',error:'DATA_UNAVAILABLE'});
          const maxFreshnessMs=Math.max(1,Number(config.monitoring?.maxStaleTriggerMs??DEFAULT_SIGNAL_FRESHNESS_MS));
          const minDataQuality=Math.max(0,Number(config.monitoring?.minDataQuality??70));
          const result=inspectPublicSignal(snapshot,now,maxFreshnessMs,minDataQuality);
          if(result.kind==='unavailable')return send(res,503,{status:'unavailable',symbol:rawSymbol,meta:publicSignalMeta({live:false,source:result.source||'Binance Public REST',asOfMs:result.asOfMs??null,now,maxFreshnessMs}),signal:emptyPublicSignal(rawSymbol,{source:result.source||'Binance Public REST',dataValid:false,lastError:result.reason}),paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',error:result.reason});
          const payload=buildPublicSignalBody(result,now,maxFreshnessMs);
          return send(res,result.kind==='ok'?200:503,payload);
        }catch(e){
          const m=String(e?.message??e);
          return send(res,503,{status:'unavailable',symbol:rawSymbol,meta:publicSignalMeta({live:false,source:'Binance Public REST',asOfMs:null,now, maxFreshnessMs:DEFAULT_SIGNAL_FRESHNESS_MS}),signal:emptyPublicSignal(rawSymbol,{source:'Binance Public REST',dataValid:false,lastError:m}),paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',error:'DATA_UNAVAILABLE'});
        }
      }
      // Device receipt is accepted only for a notification that was marked SENT to this exact FCM device.
      // Provider acceptance alone is not a device receipt; this endpoint records the Android service acknowledgement.
      if(u.pathname==='/api/push/device/receipt'&&req.method==='POST'){
        const receiptRateKey='fcm-receipt|'+(req.socket.remoteAddress||'unknown');
        if(!rateOk(receiptRateKey,60))return send(res,429,{error:'FCM_RECEIPT_RATE_LIMITED'});
        if(config.push?.provider!=='fcm'||!pushProvider?.status?.().enabled)
          return send(res,503,{error:'FCM_PUSH_NOT_ENABLED',provider:pushProvider?.status?.().provider||'none'});
        const input=await body(req,config.api.maxBodyBytes);
        const installationId=String(input.installation_id||'').trim();
        const eventId=String(input.event_id||'').trim();
        if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(installationId))
          return send(res,400,{error:'INVALID_INSTALLATION_ID'});
        if(eventId.length<1||eventId.length>256||/[\x00-\x1F\x7F]/.test(eventId))
          return send(res,400,{error:'INVALID_FCM_EVENT_ID'});
        const device=await store.getFcmDevice?.(installationId);
        if(!device||device.provider!=='fcm'||device.disabled===true)
          return send(res,403,{error:'FCM_DEVICE_NOT_REGISTERED'});
        const notifications=await store.readRecent?.('notifications',5000)||[];
        const now=Date.now();
        const receiptExists=notifications.some(row=>row?.event==='FCM_DEVICE_RECEIPT'&&
          row?.subscription_id===device.id&&String(row?.event_id||'')===eventId);
        if(receiptExists)return send(res,200,{ok:true,acknowledged:true,duplicate:true,event_id:eventId,provider:'fcm'});
        const sentAttempt=notifications.find(row=>{
          if(row?.subscription_id!==device.id||row?.status!=='SENT'||row?.event==='FCM_DEVICE_RECEIPT')return false;
          const identifiers=[row?.event_id,row?.signal_id,row?.alert_id].filter(x=>x!==null&&x!==undefined).map(String);
          if(!identifiers.includes(eventId))return false;
          const attemptedAt=Number(row?.attempted_at??row?.processed_at??0);
          return Number.isFinite(attemptedAt)&&attemptedAt>0&&attemptedAt<=now+60_000&&now-attemptedAt<=24*60*60_000;
        });
        if(!sentAttempt)return send(res,404,{error:'FCM_SENT_EVENT_NOT_FOUND'});
        const deviceAt=Number(input.device_received_at_ms);
        await store.appendNotificationAudit({
          event:'FCM_DEVICE_RECEIPT',event_class:sentAttempt.event_class||'DEVICE_RECEIPT',
          provider:'fcm',subscription_id:device.id,installation_id:installationId,
          event_id:eventId,signal_id:sentAttempt.signal_id??null,alert_id:sentAttempt.alert_id??null,
          symbol:sentAttempt.symbol??null,radar:sentAttempt.radar??null,
          source:'ANDROID_NATIVE_FCM',status:'RECEIVED',attempted_at:sentAttempt.attempted_at??null,
          device_received_at_ms:Number.isFinite(deviceAt)&&deviceAt>0?Math.trunc(deviceAt):null,
          server_received_at_ms:now,device_clock_trusted:false,
          paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'
        });
        return send(res,200,{ok:true,acknowledged:true,duplicate:false,event_id:eventId,
          provider:'fcm',server_received_at_ms:now});
      }
      // Native FCM registration is device-scoped. The high-entropy installation UUID
      // generated by the APK is the only device identifier accepted by these routes;
      // FCM registration tokens are stored server-side and never echoed in responses.
      if(u.pathname==='/api/push/device/register'&&req.method==='POST'){
        const registrationRateKey='fcm-registration|'+(req.socket.remoteAddress||'unknown');
        if(!rateOk(registrationRateKey,5))return send(res,429,{error:'FCM_REGISTRATION_RATE_LIMITED'});
        if(config.push?.provider!=='fcm'||!pushProvider?.status?.().enabled)
          return send(res,503,{error:'FCM_PUSH_NOT_ENABLED',provider:pushProvider?.status?.().provider||'none'});
        const input=await body(req,config.api.maxBodyBytes);
        const installationId=String(input.installation_id||'').trim();
        const token=String(input.token||'').trim();
        if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(installationId))
          return send(res,400,{error:'INVALID_INSTALLATION_ID'});
        if(input.notifications_enabled!==true)return send(res,403,{error:'NOTIFICATION_PERMISSION_REQUIRED'});
        if(token.length<100||token.length>4096||!/^[A-Za-z0-9:._~-]+$/.test(token))
          return send(res,400,{error:'INVALID_FCM_TOKEN'});
        if(typeof store?.upsertFcmDevice!=='function')return send(res,503,{error:'FCM_DEVICE_STORE_UNAVAILABLE'});
        let registration;
        try{registration=await store.upsertFcmDevice(installationId,token);}
        catch(error){
          if(String(error?.message||'')==='FCM_DEVICE_CAPACITY_REACHED')return send(res,503,{error:'FCM_DEVICE_CAPACITY_REACHED'});
          throw error;
        }
        return send(res,201,{ok:true,provider:'fcm',registered:true,installation_id:registration.installation_id,subscription_id:registration.id});
      }
      if(u.pathname==='/api/push/device/status'&&req.method==='GET'){
        const statusRateKey='fcm-status|'+(req.socket.remoteAddress||'unknown');
        if(!rateOk(statusRateKey,30))return send(res,429,{error:'FCM_STATUS_RATE_LIMITED'});
        const installationId=String(u.searchParams.get('installation_id')||'').trim();
        const eventId=String(u.searchParams.get('event_id')||'').trim();
        if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(installationId))
          return send(res,400,{error:'INVALID_INSTALLATION_ID'});
        if(eventId.length>256)
          return send(res,400,{error:'INVALID_FCM_EVENT_ID'});
        if(config.push?.provider!=='fcm'||!pushProvider?.status?.().enabled)
          return send(res,503,{error:'FCM_PUSH_NOT_ENABLED',provider:pushProvider?.status?.().provider||'none'});
        const device=await store.getFcmDevice?.(installationId);
        if(!device||device.disabled===true)
          return send(res,200,{provider:'fcm',registered:false,delivery_verified:false,
            reason:'NO_ACTIVE_FCM_DEVICE',paper_trading:true,real_order_execution:false});
        const notifications=await store.readRecent?.('notifications',5000)||[];
        const sentRows=notifications.filter(row=>row?.subscription_id===device.id&&
          row?.provider==='fcm'&&row?.status==='SENT'&&row?.event!=='FCM_DEVICE_RECEIPT')
          .sort((a,b)=>Number(b?.attempted_at||b?.processed_at||0)-Number(a?.attempted_at||a?.processed_at||0));
        const latestSent=sentRows[0]||null;
        const matchesEvent=(row,id)=>{
          const ids=[row?.event_id,row?.signal_id,row?.alert_id].filter(value=>value!==null&&value!==undefined).map(String);
          return ids.includes(String(id||''));
        };
        const targetEventId=eventId||latestSent?.event_id||latestSent?.signal_id||latestSent?.alert_id||'';
        const receipt=targetEventId?notifications.find(row=>row?.event==='FCM_DEVICE_RECEIPT'&&
          row?.provider==='fcm'&&row?.subscription_id===device.id&&matchesEvent(row,targetEventId)):null;
        return send(res,200,{
          provider:'fcm',registered:true,delivery_verified:Boolean(receipt),
          last_sent_at:latestSent?.attempted_at??null,last_sent_event_id:
            latestSent?.event_id??latestSent?.signal_id??latestSent?.alert_id??null,
          last_received_at:receipt?.server_received_at_ms??null,
          receipt_event_id:receipt?.event_id??null,
          pending_device_receipt:Boolean(latestSent&&!receipt),
          paper_trading:true,real_order_execution:false
        });
      }
      if(u.pathname.startsWith('/api/push/device/')&&req.method==='DELETE'){
        const installationId=decodeURIComponent(u.pathname.slice('/api/push/device/'.length));
        if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(installationId))
          return send(res,400,{error:'INVALID_INSTALLATION_ID'});
        if(typeof store?.deleteFcmDevice!=='function')return send(res,503,{error:'FCM_DEVICE_STORE_UNAVAILABLE'});
        const deleted=await store.deleteFcmDevice(installationId);
        return send(res,200,{ok:true,deleted});
      }
      if(u.pathname==='/api/push/device/test'&&req.method==='POST'){
        const stagingTestEnabled=config.environment==='staging'&&config.staging?.testPushEnabled===true;
        const productionNativeTestEnabled=config.environment==='production'&&config.push?.provider==='fcm';
        if(!stagingTestEnabled&&!productionNativeTestEnabled)
          return send(res,404,{error:'PUSH_SELF_TEST_DISABLED'});
        if(config.push?.provider!=='fcm'||!pushProvider?.status?.().enabled)
          return send(res,503,{error:'FCM_PUSH_NOT_ENABLED'});
        if(!pushManager)return send(res,503,{error:'PUSH_MANAGER_UNAVAILABLE'});
        if(!rateOk('fcm-native-test-ip|'+(req.socket.remoteAddress||'unknown'),3))
          return send(res,429,{error:'FCM_TEST_IP_RATE_LIMITED'});
        const input=await body(req,config.api.maxBodyBytes);
        const installationId=String(input.installation_id||'').trim();
        const testId=String(input.test_id||'').trim();
        if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(installationId))
          return send(res,400,{error:'INVALID_INSTALLATION_ID'});
        if(!/^[A-Za-z0-9_-]{16,64}$/.test(testId))
          return send(res,400,{error:'INVALID_TEST_ID'});
        if(typeof store?.getFcmDevice!=='function')
          return send(res,503,{error:'FCM_DEVICE_STORE_UNAVAILABLE'});
        const device=await store.getFcmDevice(installationId);
        if(!device||device.disabled||device.user_id!=='android:'+installationId)
          return send(res,409,{error:'NO_ACTIVE_FCM_DEVICE'});
        const now=Date.now();
        const last=Number(nativePushTestLastAt.get(installationId)||0);
        if(last>0&&now-last<5*60_000)
          return send(res,429,{error:'FCM_TEST_DEVICE_COOLDOWN',retry_after_ms:5*60_000-(now-last)});
        nativePushTestLastAt.set(installationId,now);
        if(nativePushTestLastAt.size>2000){
          const oldest=nativePushTestLastAt.keys().next().value;
          if(oldest!==undefined&&oldest!==installationId)nativePushTestLastAt.delete(oldest);
        }
        let result;
        try{
          result=await pushManager.notifyTestPush({userId:'android:'+installationId,testId});
        }catch(error){
          if(nativePushTestLastAt.get(installationId)===now)nativePushTestLastAt.delete(installationId);
          throw error;
        }
        if(result.status!=='SENT')nativePushTestLastAt.delete(installationId);
        if(result.status==='DUPLICATE')return send(res,409,{error:'DUPLICATE_TEST_PUSH',status:result.status});
        if(result.status==='NO_SUBSCRIPTIONS')return send(res,409,{error:'NO_ACTIVE_FCM_DEVICE'});
        if(result.status!=='SENT')return send(res,502,{ok:false,status:'FAILED',error:'FCM_TEST_SEND_FAILED'});
        return send(res,202,{ok:true,status:'SENT',provider:'fcm',installation_id:installationId,
          test_id:testId,event_id:result.event_id||null,paper_trading:true,real_order_execution:false});
      }
      if(!u.pathname.startsWith('/v1/'))return send(res,404,{error:'NOT_FOUND'});
      const user=authUser(req);if(!user)return send(res,401,{error:'UNAUTHORIZED'});
      if(u.pathname==='/v1/config'&&req.method==='GET')return send(res,200,{environment:config.environment??'unknown',symbols:config.symbols,timeframes:config.timeframes,
        push:{provider:pushProvider.status().provider,enabled:pushProvider.status().enabled,vapidPublicKey:config.push.vapidPublicKey||null,testPushEnabled:Boolean(config.staging?.testPushEnabled)}});

      if(u.pathname==='/v1/push/test'&&req.method==='POST'){
        if(config.environment!=='staging'||config.staging?.testPushEnabled!==true)return send(res,404,{error:'STAGING_TEST_PUSH_DISABLED'});
        if(!requireTrustedBrowser(req))return send(res,403,{error:'TRUSTED_ORIGIN_REQUIRED'});
        const status=pushProvider.status();
        if(status.provider!=='webpush'||!status.enabled)return send(res,503,{error:'WEB_PUSH_NOT_ENABLED'});
        if(!pushManager)return send(res,503,{error:'PUSH_MANAGER_UNAVAILABLE'});
        const result=await pushManager.notifyTestPush({userId:user,testId:(await body(req,config.api.maxBodyBytes)).test_id});
        if(result.status==='DUPLICATE')return send(res,409,{error:'DUPLICATE_TEST_PUSH',...result});
        if(result.status==='NO_SUBSCRIPTIONS')return send(res,409,{error:'NO_ACTIVE_PUSH_SUBSCRIPTIONS',...result});
        return send(res,result.status==='SENT'?202:502,{ok:result.status==='SENT',...result});
      }

      if(u.pathname==='/v1/settings'&&req.method==='GET')return send(res,200,{settings:await store.getUserSettings(user)||defaultSettings()});
      if(u.pathname==='/v1/settings'&&req.method==='PUT'){
        const s=validSettings(await body(req,config.api.maxBodyBytes),config.symbols);return send(res,200,{settings:await store.putUserSettings(user,s)});
      }
      if(u.pathname==='/v1/subscriptions'&&req.method==='GET'){
        const list=await store.getSubscriptions(user);return send(res,200,{subscriptions:list.map(DurableStore.publicSubscription)});
      }
      if(u.pathname==='/v1/subscriptions'&&req.method==='POST'){
        const s=subscriptionValid(await body(req,config.api.maxBodyBytes));const row=await store.upsertSubscription(user,s);
        return send(res,201,{subscription:DurableStore.publicSubscription(row),provider:pushProvider.status()});
      }
      const prefix='/v1/subscriptions/';
      if(u.pathname.startsWith(prefix)&&req.method==='DELETE'){
        const id=decodeURIComponent(u.pathname.slice(prefix.length));
        if(!id||id.includes('/'))return send(res,400,{error:'INVALID_SUBSCRIPTION_ID'});
        const ok=await store.deleteSubscription(user,id);return send(res,ok?200:404,{deleted:ok});
      }
      const signalPrefix='/v1/signals/';
      if(u.pathname.startsWith(signalPrefix)&&req.method==='GET'){
        const id=decodeURIComponent(u.pathname.slice(signalPrefix.length));
        const events=await store.readRecent('signals',200);const hit=events.find(x=>x.signal_id===id&&x.signal_snapshot);
        return send(res,hit?200:404,hit?{event:hit}:{error:'SIGNAL_NOT_FOUND'});
      }
      if(u.pathname==='/v1/signals'&&req.method==='GET')return send(res,200,{events:await store.readRecent('signals',Math.min(200,Number(u.searchParams.get('limit')||50)))});
      if(u.pathname==='/v1/notifications'&&req.method==='GET'){
        const events=await store.readRecent('notifications',Math.min(200,Number(u.searchParams.get('limit')||50)));
        return send(res,200,{events:events.filter(x=>x.user_id===user)});
      }
      if(u.pathname==='/v1/push/status'&&req.method==='GET')return send(res,200,pushProvider.status());
      return send(res,404,{error:'NOT_FOUND'});
    }catch(e){
      const m=String(e?.message??e);const status=/BODY_TOO_LARGE/.test(m)?413:/INVALID_|PUSH_|TIME/.test(m)?400:500;
      return send(res,status,{error:m});
    }
  });
  apiServer.startPreMoveWatchWorker=startPreMoveWatchWorker;
  apiServer.stopAdaptiveTraderWorker=()=>adaptiveTraderWorker?.stop?.()??null;
  apiServer.stopPreMoveWatchWorker=stopPreMoveWatchWorker;
  apiServer.preMoveWatchWorkerStatus=preMoveBackgroundWorkerSnapshot;
  apiServer.runPreMoveWatchScan=runPreMoveBackgroundScan;
  return apiServer;
}
