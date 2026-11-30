import {
  validateSeries,
  lastClosedIndex,
  liquidityQuality as scoreLiquidity
} from '../../phase1/radarx-phase1-engine.mjs';
import {listActiveStrategies, normalizeStrategyResult} from '../../phase1/strategy-registry.mjs';
import {FUTURE_DATA_CLOCK_SKEW_MS, futureIssues, normalizeEpochMs, timestampUnit} from '../core/data-quality.mjs';
import {finiteNumberOr} from '../core/finite-number.mjs';
import {isDirectionalCandidateSymbol,isSpotMonitorCandidateSymbol,isTokenizedSecurityCandidateSymbol} from '../core/market-wide-light-scan.mjs';

// The public request cap remains ten for API compatibility.
export const PRE_MOVE_MAX_DEEP_SCAN_PER_CYCLE = 10;
// Eight bounded closed-candle/depth pairs improve rotating market coverage per 45s cycle.
// Keep at most two pairs in flight on the 0.5-CPU DHDTech tier; eight pairs
// are processed in four waves under the absolute scan deadline.
export const PRE_MOVE_HOSTED_MAX_DEEP_SCAN_PER_CYCLE = 8;
// Do not raise this concurrency with the batch cap: the bounded-wave limit protects
// the 12-radar and 20-analyst fleet from a synchronized Pre-Move burst.
export const PRE_MOVE_MAX_CONCURRENT_DEEP_SCANS = 2;

// Low-volume priority is observation-only; it cannot bypass the independent entry/liquidity gate.
export const PRE_MOVE_LOW_VOLUME_WATCH_PRIORITY_MIN_QUOTE_VOLUME = 300_000;
// Rotate the reserved low-volume lane among the strongest four eligible bursts.
// This preserves quality filtering while preventing a single symbol from owning
// the one low-volume deep-scan slot on every completed cycle.
export const PRE_MOVE_LOW_VOLUME_WATCH_ROTATION_POOL_SIZE = 4;

// Public, versioned contract for the narrow non-entry ticker-activity monitor lane.
// Release and live-acceptance gates require this exact marker so an old container
// cannot be mistaken for a deployment that includes the monitor-only thresholds.
export const PRE_MOVE_TICKER_ACTIVITY_WATCH_CONTRACT = Object.freeze({
  version:'TICKER_ACTIVITY_MONITOR_V2',
  scanner_activity_score_floor:12,
  watch_activity_score_floor:10,
  volume_acceleration_floor:1.35,
  trade_acceleration_floor:1.30,
  min_score:62,
  min_structure_score:45,
  min_independent_flow_checks:2,
  max_activity_age_ms:4*60*1000,
  max_baseline_age_ms:5*60*1000,
  entry_eligible:false
});

export const MARKET_RADAR_DEFAULTS = Object.freeze({
  quote: 'USDT',
  scanLimit: 20,
  maxScanLimit: 50,
  returnLimit: 20,
  deepConcurrency: 4,
  deepKlines: 250,
  // Eight deep candle/depth pairs per hosted cycle in four bounded waves; full-market
  // ticker activity and the durable cursor keep discovery rotating across Spot.
  // The public hard cap remains ten for API compatibility.
  preMoveCycleScanLimit: 8,
  minQuoteVolume24h: 750000,
  minDataQuality: 70,
  minLiquidityQuality: 60,
  maxTriggerAgeMs: 30 * 60 * 1000,
  retryAttempts: 2,
  retryBaseMs: 200,
  maxBackoffMs: 2000,
  bottomDiscoveryPool: 50,
  bottomDeepConcurrency: 8,
  bottomDeepKlines: 180
});

const sleepDefault = ms => new Promise(resolve => setTimeout(resolve, ms));
const unique = a => [...new Set(a)];
const mean = a => a.length ? a.reduce((s, x) => s + Number(x), 0) / a.length : null;
const avgDefined = (values, fallback = 50) => {
  const xs = values.filter(Number.isFinite);
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : fallback;
};
const clamp = (x, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, Number(x)));

/**
 * Bound every asynchronous part of a Pre-Move scan, including persistent-store
 * reads/writes and time spent behind another scan. REST aborts alone cannot
 * release the worker when a storage promise never settles.
 */
export function awaitPreMoveScanOperation(operation,{deadlineAtMs,signal=null,stage='UNKNOWN',progress=null}={}){
  const deadline=Number(deadlineAtMs);
  const makeDeadlineError=()=>{
    const detail=progress&&typeof progress==='object'
      ?' stage='+String(stage||progress.stage||'UNKNOWN')+
        ' symbols='+String(Number(progress.symbols_completed)||0)+'/'+String(Number(progress.symbols_total)||0)
      :' stage='+String(stage||'UNKNOWN');
    const error=new Error('PRE_MOVE_SCAN_DEADLINE_EXCEEDED'+detail);
    error.name='ScanDeadlineError';
    if(progress&&typeof progress==='object')error.scan_progress={...progress,stage:String(stage||progress.stage||'UNKNOWN')};
    return error;
  };
  if(signal?.aborted===true)return Promise.reject(makeDeadlineError());
  if(!Number.isFinite(deadline)||deadline<=0)return Promise.resolve(
    typeof operation==='function'?operation():operation
  );
  const remaining=deadline-Date.now();
  if(remaining<=0)return Promise.reject(makeDeadlineError());
  return new Promise((resolve,reject)=>{
    let settled=false,timer=null;
    const cleanup=()=>{
      if(timer!==null)clearTimeout(timer);
      signal?.removeEventListener?.('abort',onAbort);
    };
    const finish=(error,value)=>{
      if(settled)return;
      settled=true;cleanup();
      error?reject(error):resolve(value);
    };
    const onAbort=()=>finish(makeDeadlineError());
    timer=setTimeout(()=>finish(makeDeadlineError()),Math.max(1,remaining));
    if(signal?.aborted===true)onAbort();
    else signal?.addEventListener?.('abort',onAbort,{once:true});
    let pending;
    try{pending=typeof operation==='function'?operation():operation;}
    catch(error){finish(error);return;}
    Promise.resolve(pending).then(value=>finish(null,value),error=>finish(error));
  });
}

export function normalizeRadarLimit(raw, defaults = MARKET_RADAR_DEFAULTS) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return defaults.scanLimit;
  return Math.max(1, Math.min(defaults.maxScanLimit, Math.trunc(n)));
}

export function validSymbolName(symbol) {
  return /^[A-Z0-9]{2,30}$/.test(String(symbol || '').toUpperCase());
}

export function isSpotTradableSymbol(symbol, quote) {
  if (!symbol || !validSymbolName(symbol.symbol)) return false;
  if (String(symbol.status || '').toUpperCase() !== 'TRADING') return false;
  if (String(symbol.quoteAsset || '').toUpperCase() !== quote) return false;
  if (symbol.isSpotTradingAllowed === false) return false;
  if (Array.isArray(symbol.permissions) && symbol.permissions.length && !symbol.permissions.includes('SPOT')) return false;
  if (!validSymbolName(symbol.baseAsset) || !validSymbolName(symbol.quoteAsset)) return false;
  if (String(symbol.baseAsset).toUpperCase() === quote) return false;
  if (String(symbol.symbol).toUpperCase() !== String(symbol.baseAsset).toUpperCase() + quote) return false;
  return true;
}

export function buildSpotUniverse(exchangeInfo, quote = MARKET_RADAR_DEFAULTS.quote) {
  const q = String(quote || MARKET_RADAR_DEFAULTS.quote).trim().toUpperCase();
  if (!Array.isArray(exchangeInfo?.symbols)) throw new Error('INVALID_EXCHANGE_INFO');
  const symbols = exchangeInfo.symbols
    .filter(x => isSpotTradableSymbol(x, q))
    .map(x => ({
      symbol: String(x.symbol).toUpperCase(),
      baseAsset: String(x.baseAsset).toUpperCase(),
      quoteAsset: q,
      status: String(x.status).toUpperCase()
    }));
  return unique(symbols.map(x => x.symbol)).map(symbol => symbols.find(x => x.symbol === symbol));
}

function logNorm(value, lo, hi) {
  const n = Math.log10(Math.max(1, Number(value)));
  const a = Math.log10(Math.max(1, lo));
  const b = Math.log10(Math.max(1, hi));
  if (b <= a) return n >= b ? 100 : 0;
  return Math.max(0, Math.min(100, (n - a) / (b - a) * 100));
}

export function normalizeTickerRow(ticker, quote) {
  if (!ticker || !validSymbolName(ticker.symbol)) return null;
  const symbol = String(ticker.symbol).toUpperCase();
  // Preserve missing/blank fields as unknown: Number(null) and Number('') both become 0.
  const lastPrice = finiteNumberOr(ticker.lastPrice,null);
  const quoteVolume = finiteNumberOr(ticker.quoteVolume,null);
  const count = finiteNumberOr(ticker.count,null);
  const change = finiteNumberOr(ticker.priceChangePercent,null);
  const highPrice24h = finiteNumberOr(ticker.highPrice,null);
  const lowPrice24h = finiteNumberOr(ticker.lowPrice,null);
  const tickerTime = ['closeTime','eventTime','openTime']
    .map(key => finiteNumberOr(ticker[key],null)).find(Number.isFinite) ?? null;
  if (!Number.isFinite(lastPrice) || lastPrice <= 0) return null;
  if (!Number.isFinite(quoteVolume) || quoteVolume < 0) return null;
  if (!Number.isFinite(count) || count < 0) return null;
  if (!Number.isFinite(change)) return null;
  return {
    symbol,
    quoteAsset: String(quote).toUpperCase(),
    lastPrice,
    quoteVolume24h: quoteVolume,
    tradeCount24h: count,
    priceChange24h: change,
    highPrice24h: Number.isFinite(highPrice24h) && highPrice24h > 0 ? highPrice24h : null,
    lowPrice24h: Number.isFinite(lowPrice24h) && lowPrice24h > 0 ? lowPrice24h : null,
    tickerTime
  };
}

/**
 * Compare two recent Binance 24h-ticker snapshots against current cumulative
 * volume/trade counters. Deltas affect discovery priority only, never signal
 * qualification; closed-candle, liquidity, anti-chase and analyst gates still decide
 * whether a candidate can be shown or notified.
 *
 * Baseline shape: {version:1,snapshots:[{captured_at,rows:{SYMBOL:{
 * quote_volume_24h,trade_count_24h}}}, ...]} with newest snapshot first.
 */
export function buildPreMoveTickerActivitySignals(tickerRows, baselineState, now = Date.now()) {
  const out=new Map();
  const snapshots=Array.isArray(baselineState?.snapshots)?baselineState.snapshots:[];
  if(baselineState?.version!==1||snapshots.length<2||!Number.isFinite(Number(now)))return out;
  const latest=snapshots[0],older=snapshots[1];
  const latestAt=Number(latest?.captured_at),olderAt=Number(older?.captured_at),currentAt=Number(now);
  const currentWindowMs=currentAt-latestAt,previousWindowMs=latestAt-olderAt;
  if(!Number.isFinite(latestAt)||!Number.isFinite(olderAt)||
     currentWindowMs<20_000||currentWindowMs>5*60_000||
     previousWindowMs<20_000||previousWindowMs>10*60_000)return out;
  const currentMinutes=currentWindowMs/60_000,previousMinutes=previousWindowMs/60_000;
  const recentRows=latest?.rows&&typeof latest.rows==='object'?latest.rows:{};
  const priorRows=older?.rows&&typeof older.rows==='object'?older.rows:{};
  for(const row of (Array.isArray(tickerRows)?tickerRows:[])){
    const symbol=String(row?.symbol||'').trim().toUpperCase();
    const quoteVolume=Number(row?.quoteVolume24h),tradeCount=Number(row?.tradeCount24h);
    const recent=recentRows[symbol],prior=priorRows[symbol];
    const recentQuote=Number(recent?.quote_volume_24h),priorQuote=Number(prior?.quote_volume_24h);
    const recentTrades=Number(recent?.trade_count_24h),priorTrades=Number(prior?.trade_count_24h);
    if(!symbol||![quoteVolume,tradeCount,recentQuote,priorQuote,recentTrades,priorTrades].every(Number.isFinite)||
       quoteVolume<0||tradeCount<0||recentQuote<0||priorQuote<0||recentTrades<0||priorTrades<0)continue;
    const volumeRate=Math.max(0,quoteVolume-recentQuote)/currentMinutes;
    const previousVolumeRate=Math.max(0,recentQuote-priorQuote)/previousMinutes;
    const tradeRate=Math.max(0,tradeCount-recentTrades)/currentMinutes;
    const previousTradeRate=Math.max(0,recentTrades-priorTrades)/previousMinutes;
    const averageVolumeRate=Math.max(1,quoteVolume/1440);
    const averageTradeRate=Math.max(0.1,tradeCount/1440);
    const volumeFloor=Math.max(20,averageVolumeRate*0.20);
    const tradeFloor=Math.max(0.5,averageTradeRate*0.20);
    const volumeRatio=volumeRate/Math.max(previousVolumeRate,volumeFloor);
    const tradeRatio=tradeRate/Math.max(previousTradeRate,tradeFloor);
    const volumeActive=volumeRate>=Math.max(100,averageVolumeRate*0.30);
    const tradesActive=tradeRate>=Math.max(2,averageTradeRate*0.30);
    const volumeScore=volumeActive&&volumeRatio>=1.35
      ?Math.min(10,Math.max(0,Math.log2(volumeRatio/1.1)*4.5)):0;
    const tradeScore=tradesActive&&tradeRatio>=1.30
      ?Math.min(7,Math.max(0,Math.log2(tradeRatio/1.1)*3.5)):0;
    const confluenceBonus=volumeScore>0&&tradeScore>0?3:0;
    const score=Math.round(Math.min(20,volumeScore+tradeScore+confluenceBonus)*100)/100;
    if(score<3)continue;
    out.set(symbol,{
      score,
      volume_delta_per_minute:Math.round(volumeRate*100)/100,
      trade_delta_per_minute:Math.round(tradeRate*100)/100,
      volume_acceleration_ratio:Math.round(volumeRatio*100)/100,
      trade_acceleration_ratio:Math.round(tradeRatio*100)/100,
      observed_at:currentAt,
      baseline_age_ms:currentAt-latestAt
    });
  }
  return out;
}

export function rankTickerRows(tickers, symbols, {
  minQuoteVolume24h = MARKET_RADAR_DEFAULTS.minQuoteVolume24h,
  limit = MARKET_RADAR_DEFAULTS.scanLimit
} = {}) {
  const allowed = new Set(symbols.map(x => x.symbol));
  const rows = (Array.isArray(tickers) ? tickers : [])
    .map(x => normalizeTickerRow(x, symbols[0]?.quoteAsset || 'USDT'))
    .filter(Boolean)
    .filter(x => allowed.has(x.symbol))
    .filter(x => x.quoteVolume24h >= minQuoteVolume24h);
  const maxVolume = Math.max(minQuoteVolume24h * 1000, ...rows.map(x => x.quoteVolume24h));
  const maxTrades = Math.max(1000000, ...rows.map(x => x.tradeCount24h));

  return rows
    .map(x => ({
      ...x,
      pre_rank_score:
        logNorm(x.quoteVolume24h, minQuoteVolume24h, maxVolume) * 0.55 +
        logNorm(x.tradeCount24h, 100, maxTrades) * 0.25 +
        Math.max(0, Math.min(100, Math.abs(x.priceChange24h) * 5)) * 0.20
    }))
    .sort((a, b) =>
      b.pre_rank_score - a.pre_rank_score ||
      b.quoteVolume24h - a.quoteVolume24h ||
      b.tradeCount24h - a.tradeCount24h ||
      a.symbol.localeCompare(b.symbol)
    )
    .slice(0, Math.max(0, Math.trunc(limit)));
}

export function rankBottomTickerRows(tickers, symbols, {
  minQuoteVolume24h = MARKET_RADAR_DEFAULTS.minQuoteVolume24h,
  limit = MARKET_RADAR_DEFAULTS.bottomDiscoveryPool
} = {}) {
  const allowed = new Set(symbols.map(x => x.symbol));
  const rows = (Array.isArray(tickers) ? tickers : [])
    .map(x => normalizeTickerRow(x, symbols[0]?.quoteAsset || 'USDT'))
    .filter(Boolean)
    .filter(x => allowed.has(x.symbol))
    .filter(x => x.quoteVolume24h >= minQuoteVolume24h);

  const maxVolume = Math.max(minQuoteVolume24h * 1000, ...rows.map(x => x.quoteVolume24h));
  const maxTrades = Math.max(1000000, ...rows.map(x => x.tradeCount24h));

  return rows
    .map(x => {
      const range = Number.isFinite(x.highPrice24h) && Number.isFinite(x.lowPrice24h) && x.highPrice24h > x.lowPrice24h
        ? x.highPrice24h - x.lowPrice24h
        : null;
      const position = range && Number.isFinite(x.lastPrice)
        ? clamp((x.lastPrice - x.lowPrice24h) / range * 100)
        : 50;
      const drawdownPct = x.highPrice24h > 0
        ? clamp((x.highPrice24h - x.lastPrice) / x.highPrice24h * 100)
        : 0;
      const proximityScore = 100 - position;
      const drawdownScore = clamp(drawdownPct * 5);
      const sellOffScore = clamp(50 - x.priceChange24h * 4);
      const liquidityScore = logNorm(x.quoteVolume24h, minQuoteVolume24h, maxVolume);
      const activityScore = logNorm(x.tradeCount24h, 100, maxTrades);
      return {
        ...x,
        bottom_discovery_score:
          proximityScore * 0.38 +
          drawdownScore * 0.27 +
          sellOffScore * 0.15 +
          liquidityScore * 0.12 +
          activityScore * 0.08,
        range_position_pct: position,
        drawdown_from_high_pct: drawdownPct
      };
    })
    .sort((a, b) =>
      b.bottom_discovery_score - a.bottom_discovery_score ||
      b.quoteVolume24h - a.quoteVolume24h ||
      a.symbol.localeCompare(b.symbol)
    )
    .slice(0, Math.max(1, Math.trunc(limit)));
}

function normalizeRawKlines(rows, source, now) {
  if (!Array.isArray(rows)) return [];
  return rows.map(row => {
    if (!Array.isArray(row) || row.length < 11) return null;
    return {
      openTime: normalizeEpochMs(row[0], 'openTime'),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
      closeTime: normalizeEpochMs(row[6], 'closeTime'),
      quoteVolume: Number(row[7]),
      tradeCount: Number(row[8]),
      takerBuyBaseVolume: Number(row[9]),
      takerBuyQuoteVolume: Number(row[10]),
      closed: Number(row[6]) < now,
      source: 'BINANCE_PUBLIC_REST',
      sourceUrl: source ?? null
    };
  }).filter(Boolean);
}

function futureData(candles, now) {
  return futureIssues(candles, now).length > 0;
}

function emitTimeDiagnostics({symbol, series, ticker, completedAt, sources}) {
  if (process.env.RADARX_TIME_DIAGNOSTICS !== '1') return;
  const trigger = Array.isArray(series['15m']) ? series['15m'] : [];
  const latestKline = trigger.at(-1) ?? null;
  const latestClosedKline = latestClosed(trigger);
  const units = [...new Set(['4h','1h','15m'].flatMap(tf => (series[tf] || []).slice(-2).flatMap(c => [timestampUnit(c.openTime), timestampUnit(c.closeTime)])))];
  const all = ['4h','1h','15m'].flatMap(tf => series[tf] || []);
  console.info('RADARX_TIME_DIAGNOSTIC', JSON.stringify({
    symbol,
    serverNowMs: completedAt,
    latestKlineOpenTime: latestKline?.openTime ?? null,
    latestKlineCloseTime: latestKline?.closeTime ?? null,
    latestClosedKlineOpenTime: latestClosedKline?.openTime ?? null,
    latestClosedKlineCloseTime: latestClosedKline?.closeTime ?? null,
    latestTickerTime: Number.isFinite(Number(ticker?.tickerTime)) ? Number(ticker.tickerTime) : null,
    timestampUnit: units.length === 1 ? units[0] : units,
    source: [...new Set(sources.filter(Boolean))].join(' | ') || 'UNKNOWN',
    currentOpenCandle: Boolean(latestKline && latestKline.openTime <= completedAt && latestKline.closeTime > completedAt && latestKline.closed === false),
    futureIssues: futureIssues(all, completedAt),
    clockSkewToleranceMs: FUTURE_DATA_CLOCK_SKEW_MS
  }));
}

function latestClosed(candles) {
  const index = lastClosedIndex(candles);
  return index >= 0 ? candles[index] : null;
}

function freshnessMs(candles, fetchedAt) {
  const last = latestClosed(candles);
  if (!last) return Infinity;
  return Math.max(0, fetchedAt - Number(last.closeTime));
}

const REQUIRED_DATA_TIMEFRAMES=Object.freeze({'4h':'4h','1h':'1h','15m':'15m',EMA20:'1h',EMA50:'1h',EMA100:'1h',EMA200:'1h',ADX14:'1h','+DI14':'1h','-DI14':'1h',MACD12_26_9:'MACD',BB20_2:'1h',RSI14:'1h',DAILY_VWAP:'15m',RVOL20:'15m',PRICE_ACTION:'15m',ATR14:'15m',ATR_BASELINE20:'15m',PRICE_CONFIRMATION:'15m'});
const TIMEFRAME_MS=Object.freeze({'15m':900000,'1h':3600000,'4h':14400000});
function requirementAvailable(required,context){
  const tf=REQUIRED_DATA_TIMEFRAMES[required];
  if(tf==='MACD')return Array.isArray(context.series['1h'])&&context.series['1h'].length>0&&Array.isArray(context.series['4h'])&&context.series['4h'].length>0;
  if(tf)return Array.isArray(context.series[tf])&&context.series[tf].length>0;
  if(required==='depth')return Boolean(context.depth?.bids?.length&&context.depth?.asks?.length);
  if(required==='ticker24h')return Number.isFinite(Number(context.ticker?.quoteVolume24h))&&Number.isFinite(Number(context.ticker?.tradeCount24h));
  return false;
}
function requiredDataStatus(strategy,context){
  const required=[...strategy.requiredData],available=required.filter(x=>requirementAvailable(x,context)),missing=required.filter(x=>!available.includes(x));
  return {required,available,missing,ratio:required.length?available.length/required.length:0};
}
function makeInsufficientStrategyResult(strategy,status){
  return {strategy:strategy.id,direction:'NONE',state:'INSUFFICIENT_DATA',score:{},evidence:{required_data:status.required,available_data:status.available,missing_data:status.missing},reasonCodes:['INSUFFICIENT_DATA','MISSING_REQUIRED_DATA'],hardGatesPassed:false,dataQuality:0};
}
function buildStrategyBook(depth,liquidity){
  if(!depth?.bids?.length||!depth?.asks?.length)return null;
  const totalDepth=Number(liquidity?.totalDepth),bidDepth=Number(liquidity?.bidDepth),askDepth=Number(liquidity?.askDepth);
  const obi=Number.isFinite(totalDepth)&&totalDepth>0&&Number.isFinite(bidDepth)&&Number.isFinite(askDepth)?(bidDepth-askDepth)/totalDepth:null;
  return {bid:Number(liquidity?.bid),ask:Number(liquidity?.ask),spreadBps:Number.isFinite(Number(liquidity?.spreadBps))?Number(liquidity.spreadBps):null,obi,liquidityQuality:Number(liquidity?.quality)||0};
}
function strategyHardGateStatus(strategy,status,context,liquidity,rawResult){
  const failed=[];
  if(status.missing.length)failed.push('MISSING_REQUIRED_DATA');
  for(const tf of ['4h','1h','15m'])if(status.required.includes(tf)&&(!Array.isArray(context.series[tf])||!context.validSeries[tf]))failed.push('CANDLE_INTEGRITY_FAILURE:'+tf);
  if(context.future)failed.push('FUTURE_DATA');
  if(context.staleTimeframes.some(tf=>status.required.includes(tf)))failed.push('STALE_DATA');
  if(strategy.hardGates.includes('LIQUIDITY_GATE')&&liquidity.allowed!==true)failed.push('LIQUIDITY_GATE_FAILED');
  if(rawResult?.hardGatesPassed===false)failed.push('STRATEGY_HARD_GATE_FAILED');
  return {passed:failed.length===0&&rawResult?.state!=='INSUFFICIENT_DATA',failed:[...new Set(failed)]};
}
function chooseStrategy(strategies){
  return [...strategies].filter(function(x){return (x.signal_state==='CONFIRMED'||x.signal_state==='CANDIDATE')&&Number.isFinite(Number(x.score?.value));}).sort(function(a,b){return Number(b.score.value)-Number(a.score.value);})[0]||null;
}
function evaluateRegisteredStrategies(args){
  const strategies=args.strategies,series=args.series,depth=args.depth,ticker=args.ticker,liquidity=args.liquidity,context={series,depth,ticker,future:args.future,staleTimeframes:args.staleTimeframes,validSeries:args.validSeries};
  const book=buildStrategyBook(depth,liquidity);
  let overrideResults=null;
  if(typeof args.overrideEvaluator==='function'){
    const legacy=args.overrideEvaluator({symbol:ticker.symbol,series4h:series['4h'],series1h:series['1h'],series15m:series['15m'],book,bookRaw:depth,ticker24hRaw:{quoteVolume:String(ticker.quoteVolume24h),count:String(ticker.tradeCount24h)},source:'BINANCE_PUBLIC_REST',now:args.now},args.config?{config:args.config}:undefined);
    overrideResults=new Map(Object.values(legacy?.strategies||{}).map(function(result){return [result?.strategy,result];}));
  }
  return strategies.map(function(strategy){
    const status=requiredDataStatus(strategy,context);
    let raw;
    if(status.missing.length){
      raw=makeInsufficientStrategyResult(strategy,status);
    }else{
      try{
        if(overrideResults?.has(strategy.id)){
          raw=overrideResults.get(strategy.id);
        }else{
          raw=strategy.evaluator({symbol:ticker.symbol,series4h:series['4h'],series1h:series['1h'],series15m:series['15m'],book,bookRaw:depth,ticker24hRaw:{quoteVolume:String(ticker.quoteVolume24h),count:String(ticker.tradeCount24h)},liquidityQuality:liquidity.quality,config:args.config,source:'BINANCE_PUBLIC_REST',now:args.now});
        }
      }catch(error){
        raw={strategy:strategy.id,direction:'NONE',state:'REJECTED',score:{},evidence:{error:String(error?.message||error)},reasonCodes:['STRATEGY_EVALUATION_ERROR'],hardGatesPassed:false,dataQuality:0};
      }
    }
    const gates=strategyHardGateStatus(strategy,status,context,liquidity,raw);
    const normalized=normalizeStrategyResult(strategy.id,raw,{coverage:{required:status.required,available:status.available,ratio:status.ratio},hardGatesPassed:gates.passed,dataQuality:gates.passed?100:0});
    const accepted=gates.passed&&(normalized.signal_state==='CANDIDATE'||normalized.signal_state==='CONFIRMED')&&normalized.score.value!==null;
    return Object.assign({},normalized,{state:normalized.signal_state,accepted,hard_gates_passed:gates.passed,hard_gate_status:gates,missing_required_data:status.missing});
  });
}
function decisionBand(score) {
  if (!Number.isFinite(score)) return 'insufficient';
  if (score >= 80) return 'strong';
  if (score >= 65) return 'positive';
  if (score >= 50) return 'watch';
  if (score >= 35) return 'weak';
  return 'reject';
}

function combineSource(sources) {
  const clean = unique(sources.filter(Boolean));
  return clean.length === 1 ? clean[0] : clean.join(' | ') || 'Binance Public REST';
}

function ema(values, period) {
  const xs = values.filter(Number.isFinite);
  if (!xs.length) return null;
  const p = Math.max(2, Math.trunc(period));
  const seed = xs.slice(0, Math.min(p, xs.length)).reduce((a,b)=>a+b,0) / Math.min(p, xs.length);
  let out = seed;
  const alpha = 2 / (p + 1);
  for (const value of xs.slice(Math.min(p, xs.length))) out = alpha * value + (1 - alpha) * out;
  return out;
}

function rsiSeries(values, period = 14) {
  const xs = values.map(Number).filter(Number.isFinite);
  if (xs.length < period + 1) return [];
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = xs[i] - xs[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  const out = Array(period).fill(null);
  out.push(avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss)));
  for (let i = period + 1; i < xs.length; i++) {
    const d = xs[i] - xs[i - 1];
    const g = Math.max(0, d);
    const l = Math.max(0, -d);
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out.push(avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss)));
  }
  return out;
}

function pivotLows(candles, left = 2, right = 2) {
  const out = [];
  for (let i = left; i < candles.length - right; i++) {
    const low = Number(candles[i]?.low);
    if (!Number.isFinite(low)) continue;
    let ok = true;
    for (let j = 1; j <= left; j++) if (!(low <= Number(candles[i-j]?.low))) ok = false;
    for (let j = 1; j <= right; j++) if (!(low <= Number(candles[i+j]?.low))) ok = false;
    if (ok) out.push({index:i, price:low, time:Number(candles[i]?.closeTime)||null});
  }
  return out;
}

function pivotHighs(candles, left = 2, right = 2) {
  const out = [];
  for (let i = left; i < candles.length - right; i++) {
    const high = Number(candles[i]?.high);
    if (!Number.isFinite(high)) continue;
    let ok = true;
    for (let j = 1; j <= left; j++) if (!(high >= Number(candles[i-j]?.high))) ok = false;
    for (let j = 1; j <= right; j++) if (!(high >= Number(candles[i+j]?.high))) ok = false;
    if (ok) out.push({index:i, price:high, time:Number(candles[i]?.closeTime)||null});
  }
  return out;
}

export function buildBottomMarketContext(series, ticker, now, {book=null, liquidity=null}={}) {
  const raw15 = Array.isArray(series?.['15m']) ? series['15m'] : [];
  const closed15 = raw15.filter(c =>
    c?.closed !== false &&
    Number.isFinite(Number(c?.closeTime)) &&
    Number(c.closeTime) <= now &&
    Number.isFinite(Number(c?.close)) &&
    Number.isFinite(Number(c?.high)) &&
    Number.isFinite(Number(c?.low))
  );
  const last24 = closed15.slice(-96);
  const closes = last24.map(c=>Number(c.close));
  const highs = last24.map(c=>Number(c.high));
  const lows = last24.map(c=>Number(c.low));
  const volumes = last24.map(c=>Number(c.volume)).filter(Number.isFinite);
  const currentPrice = Number(ticker?.lastPrice);

  const candleHigh = highs.length ? Math.max(...highs) : null;
  const candleLow = lows.length ? Math.min(...lows) : null;
  const high24h = Number.isFinite(Number(ticker?.highPrice24h)) && Number(ticker.highPrice24h)>0
    ? Number(ticker.highPrice24h) : candleHigh;
  const low24h = Number.isFinite(Number(ticker?.lowPrice24h)) && Number(ticker.lowPrice24h)>0
    ? Number(ticker.lowPrice24h) : candleLow;

  const highsPivots = pivotHighs(last24);
  const lowsPivots = pivotLows(last24);
  const latestHigh = highsPivots.at(-1) || null;
  const priorLowBeforeHigh = latestHigh
    ? [...lowsPivots].reverse().find(x=>x.index < latestHigh.index) || null
    : lowsPivots.at(-1) || null;
  const lastRiseHigh = latestHigh || (Number.isFinite(high24h) ? {price:high24h,time:null,index:null} : null);
  const lastRiseLow = priorLowBeforeHigh || (Number.isFinite(low24h) ? {price:low24h,time:null,index:null} : null);

  const lastRisePct = lastRiseLow && lastRiseHigh && lastRiseLow.price>0
    ? (lastRiseHigh.price-lastRiseLow.price)/lastRiseLow.price*100 : null;
  const drawdownFromLastRiseHighPct = lastRiseHigh && lastRiseHigh.price>0 && Number.isFinite(currentPrice)
    ? (lastRiseHigh.price-currentPrice)/lastRiseHigh.price*100 : null;
  const recoveryFromLastRiseLowPct = lastRiseLow && lastRiseLow.price>0 && Number.isFinite(currentPrice)
    ? (currentPrice-lastRiseLow.price)/lastRiseLow.price*100 : null;

  const range = Number.isFinite(high24h)&&Number.isFinite(low24h)&&high24h>low24h ? high24h-low24h : null;
  const rangePositionPct = range && Number.isFinite(currentPrice) ? (currentPrice-low24h)/range*100 : null;

  const rsi = rsiSeries(closes,14);
  const currentRsi = rsi.at(-1) ?? null;
  const prevRsi = rsi.at(-2) ?? null;
  const lowPivots = lowsPivots.slice(-3);
  let bullishDivergence = false;
  if (lowPivots.length >= 2) {
    const a=lowPivots.at(-2), b=lowPivots.at(-1);
    const ra=Number(rsi[a.index]), rb=Number(rsi[b.index]);
    bullishDivergence = Number.isFinite(ra)&&Number.isFinite(rb)&&b.price<a.price&&rb>ra+1.5;
  }
  const rsiScore = Number.isFinite(currentRsi)
    ? bullishDivergence ? 90 : currentRsi<=30 ? 82 : currentRsi<=40 ? 72 : currentRsi<=50 ? 58 : currentRsi<=60 ? 45 : 30
    : null;

  const stochWindow=last24.slice(-14);
  const stHigh=Math.max(...stochWindow.map(c=>Number(c.high)).filter(Number.isFinite));
  const stLow=Math.min(...stochWindow.map(c=>Number(c.low)).filter(Number.isFinite));
  const stochK=Number.isFinite(currentPrice)&&stHigh>stLow ? (currentPrice-stLow)/(stHigh-stLow)*100 : null;
  const prev14=last24.slice(-15,-1);
  const prevHigh=Math.max(...prev14.map(c=>Number(c.high)).filter(Number.isFinite));
  const prevLow=Math.min(...prev14.map(c=>Number(c.low)).filter(Number.isFinite));
  const prevClose=Number(closes.at(-2));
  const prevStoch=Number.isFinite(prevClose)&&prevHigh>prevLow ? (prevClose-prevLow)/(prevHigh-prevLow)*100 : null;
  const stochasticScore = Number.isFinite(stochK)
    ? stochK<=20 && Number.isFinite(prevStoch) && stochK>prevStoch ? 92
      : stochK<=30 ? 76
      : stochK<=50 ? 58
      : 35
    : null;

  const obvWindow=last24.slice(-32);
  let obv=0;
  for(let i=1;i<obvWindow.length;i++){
    const a=Number(obvWindow[i-1]?.close),b=Number(obvWindow[i]?.close),v=Number(obvWindow[i]?.volume);
    if(!Number.isFinite(a)||!Number.isFinite(b)||!Number.isFinite(v)) continue;
    if(b>a) obv+=v; else if(b<a) obv-=v;
  }
  const upVol=obvWindow.slice(-8).reduce((s,c)=>s+(Number(c.close)>Number(c.open)?Number(c.volume):0),0);
  const downVol=obvWindow.slice(-8).reduce((s,c)=>s+(Number(c.close)<Number(c.open)?Number(c.volume):0),0);
  const obvScore = upVol+downVol>0 ? Math.max(0,Math.min(100,50+(upVol-downVol)/(upVol+downVol)*50)) : null;

  const volShort=last24.slice(-8).map(c=>Number(c.volume)).filter(Number.isFinite);
  const volBase=last24.slice(-40,-8).map(c=>Number(c.volume)).filter(Number.isFinite);
  const avgShort=volShort.length?volShort.reduce((a,b)=>a+b,0)/volShort.length:null;
  const avgBase=volBase.length?volBase.reduce((a,b)=>a+b,0)/volBase.length:null;
  const rvolRatio=Number.isFinite(avgShort)&&Number.isFinite(avgBase)&&avgBase>0?avgShort/avgBase:null;
  const priceShort=Number(closes.at(-1))-Number(closes[Math.max(0,closes.length-9)]);
  const priceBase=Number(closes[Math.max(0,closes.length-17)])-Number(closes[Math.max(0,closes.length-25)]);
  const volumePriceDivergence = Number.isFinite(rvolRatio)
    ? rvolRatio>=1.35 && priceShort<=0 ? 84
      : rvolRatio>=1.15 && priceShort>0 ? 78
      : rvolRatio<0.8 && priceShort<=0 ? 64
      : 45
    : null;

  const ema20_1h=ema((series?.['1h']||[]).filter(c=>c?.closed!==false).map(c=>Number(c.close)).filter(Number.isFinite),20);
  const ema50_1h=ema((series?.['1h']||[]).filter(c=>c?.closed!==false).map(c=>Number(c.close)).filter(Number.isFinite),50);
  const emaReclaim = Number.isFinite(currentPrice)&&Number.isFinite(ema20_1h)&&Number.isFinite(ema50_1h)
    ? currentPrice>ema20_1h && ema20_1h>=ema50_1h ? 88
      : currentPrice>ema20_1h ? 68
      : currentPrice>ema50_1h ? 55
      : 28
    : null;

  const recentRange=last24.slice(-24);
  const rangeLow=Math.min(...recentRange.map(c=>Number(c.low)).filter(Number.isFinite));
  const rangeHigh=Math.max(...recentRange.map(c=>Number(c.high)).filter(Number.isFinite));
  const latestClosed=recentRange.at(-1);
  const priorLows=recentRange.slice(0,-1).map(c=>Number(c.low)).filter(Number.isFinite);
  const priorRangeLow=priorLows.length?Math.min(...priorLows):null;
  const spring = latestClosed && Number.isFinite(priorRangeLow)
    ? Number(latestClosed.low)<priorRangeLow && Number(latestClosed.close)>priorRangeLow
    : false;
  const avgRangeVol = recentRange.map(c=>Number(c.volume)).filter(Number.isFinite);
  const avgRv=avgRangeVol.length?avgRangeVol.reduce((a,b)=>a+b,0)/avgRangeVol.length:null;
  const springVol=Number(latestClosed?.volume);
  const wyckoffScore = spring
    ? Number.isFinite(avgRv)&&springVol>avgRv*1.2 ? 94 : 82
    : Number.isFinite(rvolRatio)&&rvolRatio<0.85 && Number.isFinite(rangeLow)&&Number.isFinite(rangeHigh) ? 58 : 38;

  const vwapDen=last24.reduce((s,c)=>s+(Number(c.volume)||0),0);
  const vwapNum=last24.reduce((s,c)=>s+(((Number(c.high)+Number(c.low)+Number(c.close))/3)*(Number(c.volume)||0)),0);
  const vwap= vwapDen>0 ? vwapNum/vwapDen : null;
  const vwapScore=Number.isFinite(currentPrice)&&Number.isFinite(vwap)
    ? currentPrice>=vwap ? 76 : Math.max(25,76-Math.min(45,(vwap-currentPrice)/vwap*250))
    : null;

  const recent8=last24.slice(-8);
  const prev8=last24.slice(-16,-8);
  const sumFinite=(rows,field)=>rows.reduce((s,x)=>{const v=Number(x?.[field]);return s+(Number.isFinite(v)&&v>0?v:0)},0);
  const recentVolume=sumFinite(recent8,'volume');
  const recentTakerBuy=sumFinite(recent8,'takerBuyBaseVolume');
  const prevTakerBuy=sumFinite(prev8,'takerBuyBaseVolume');
  const recentBuyRatio=recentVolume>0?recentTakerBuy/recentVolume:null;
  const prevVolume=sumFinite(prev8,'volume');
  const prevBuyRatio=prevVolume>0?prevTakerBuy/prevVolume:null;
  const buyRatioScore=Number.isFinite(recentBuyRatio)
    ? clamp(50+(recentBuyRatio-.5)*220+(Number.isFinite(prevBuyRatio)?(recentBuyRatio-prevBuyRatio)*180:0))
    : null;

  const mid=Number.isFinite(Number(liquidity?.bid))&&Number.isFinite(Number(liquidity?.ask))
    ? (Number(liquidity.bid)+Number(liquidity.ask))/2
    : Number.isFinite(currentPrice)?currentPrice:null;
  const depthBand=.005;
  const levels=Array.isArray(book?.bids)&&Array.isArray(book?.asks)
    ? {bids:book.bids.filter(x=>Array.isArray(x)&&Number(x[0])>0&&Number(x[1])>=0),
       asks:book.asks.filter(x=>Array.isArray(x)&&Number(x[0])>0&&Number(x[1])>=0)}
    : {bids:[],asks:[]};
  const bandBids=mid>0?levels.bids.filter(x=>Number(x[0])>=mid*(1-depthBand)):[];
  const bandAsks=mid>0?levels.asks.filter(x=>Number(x[0])<=mid*(1+depthBand)):[];
  const bidNotionals=bandBids.map(x=>Number(x[0])*Number(x[1])).filter(Number.isFinite);
  const askNotionals=bandAsks.map(x=>Number(x[0])*Number(x[1])).filter(Number.isFinite);
  const bidDepthBook=bidNotionals.reduce((a,b)=>a+b,0);
  const askDepthBook=askNotionals.reduce((a,b)=>a+b,0);
  const orderbookImbalance=bidDepthBook+askDepthBook>0
    ? (bidDepthBook-askDepthBook)/(bidDepthBook+askDepthBook) : null;
  const orderbookImbalanceScore=Number.isFinite(orderbookImbalance)
    ? clamp(50+orderbookImbalance*180) : null;
  const largestBid=Math.max(0,...bidNotionals);
  const largestAsk=Math.max(0,...askNotionals);
  const largestBidShare=bidDepthBook>0?largestBid/bidDepthBook:null;
  const largestAskShare=askDepthBook>0?largestAsk/askDepthBook:null;
  const whaleScore=Number.isFinite(largestBidShare)&&Number.isFinite(largestAskShare)
    ? clamp(50+(largestBidShare-largestAskShare)*220+
      (Number.isFinite(orderbookImbalance)?orderbookImbalance*60:0))
    : null;
  const largestBidLevel=bandBids.find(x=>Number(x[0])*Number(x[1])===largestBid);
  const largestAskLevel=bandAsks.find(x=>Number(x[0])*Number(x[1])===largestAsk);
  const nearestBidWallPct=largestBid>0&&mid>0&&largestBidLevel
    ? ((mid-Number(largestBidLevel[0]))/mid)*100 : null;
  const nearestAskWallPct=largestAsk>0&&mid>0&&largestAskLevel
    ? ((Number(largestAskLevel[0])-mid)/mid)*100 : null;

  const downVolRecent=recent8.reduce((s,x)=>s+(Number(x.close)<Number(x.open)?Number(x.volume)||0:0),0);
  const downVolPrev=prev8.reduce((s,x)=>s+(Number(x.close)<Number(x.open)?Number(x.volume)||0:0),0);
  const downVolTrend=downVolPrev>0?downVolRecent/downVolPrev:null;
  const lowerWickRecent=recent8.map(x=>{
    const h=Number(x.high),l=Number(x.low),o=Number(x.open),cl=Number(x.close),r=h-l;
    return r>0?Math.max(0,(Math.min(o,cl)-l)/r):0;
  }).filter(Number.isFinite);
  const avgLowerWick=lowerWickRecent.length?mean(lowerWickRecent):null;
  const localLow=last24.length?Math.min(...last24.map(x=>Number(x.low)).filter(Number.isFinite)):null;
  const lastClose=Number(closes.at(-1));
  const lastRange=Number(latestClosed?.high)-Number(latestClosed?.low);
  const holdLow=Number.isFinite(localLow)&&Number.isFinite(lastClose)&&Number.isFinite(lastRange)
    ? (lastClose-localLow)/Math.max(lastRange,1e-12) : null;
  const exhaustionScore=avgDefined([
    Number.isFinite(recentBuyRatio)?clamp(50+(recentBuyRatio-.5)*220):null,
    Number.isFinite(downVolTrend)?clamp(60+(1-downVolTrend)*100):null,
    Number.isFinite(avgLowerWick)?clamp(40+avgLowerWick*100):null,
    bullishDivergence?92:null,
    spring?94:null
  ],null);

  const bbVals=closes.slice(-60);
  let bbWidthNow=null,bbWidthBase=null,bbWidthRatio=null;
  if(bbVals.length>=40){
    const bbWidths=[];
    for(let i=19;i<bbVals.length;i++){
      const w=bbVals.slice(i-19,i+1);
      const mu=avgDefined(w,null);
      const sd=Math.sqrt(avgDefined(w.map(v=>(v-mu)**2),null));
      bbWidths.push(mu>0?4*sd/mu:null);
    }
    const validWidths=bbWidths.filter(Number.isFinite);
    bbWidthNow=validWidths.at(-1)??null;
    const baseWidths=validWidths.slice(-21,-1);
    bbWidthBase=baseWidths.length?avgDefined(baseWidths,null):null;
    bbWidthRatio=Number.isFinite(bbWidthNow)&&Number.isFinite(bbWidthBase)&&bbWidthBase>0?bbWidthNow/bbWidthBase:null;
  }
  const atrRanges=last24.map(x=>Number(x.high)-Number(x.low)).filter(Number.isFinite);
  const atrRecent=atrRanges.slice(-8).length?avgDefined(atrRanges.slice(-8),null):null;
  const atrBase=atrRanges.slice(-40,-8).length?avgDefined(atrRanges.slice(-40,-8),null):null;
  const atrContractionRatio=Number.isFinite(atrRecent)&&Number.isFinite(atrBase)&&atrBase>0?atrRecent/atrBase:null;
  const dryUpRatio=Number.isFinite(rvolRatio)?rvolRatio:null;
  const squeezeScore=avgDefined([
    Number.isFinite(bbWidthRatio)?clamp(100-(bbWidthRatio*85)):null,
    Number.isFinite(atrContractionRatio)?clamp(100-(atrContractionRatio*85)):null,
    Number.isFinite(dryUpRatio)?clamp(100-(dryUpRatio*70)):null
  ],null);

  const roc4=closes.length>=5&&Number.isFinite(Number(closes.at(-5))) && Number(closes.at(-5))>0
    ? (lastClose-Number(closes.at(-5)))/Number(closes.at(-5))*100 : null;
  const rocPrev4=closes.length>=9&&Number.isFinite(Number(closes.at(-9))) && Number(closes.at(-9))>0
    ? (Number(closes.at(-5))-Number(closes.at(-9)))/Number(closes.at(-9))*100 : null;
  const rsiSlope=Number.isFinite(currentRsi)&&Number.isFinite(prevRsi)?currentRsi-prevRsi:null;
  const atrExpansionRatio=Number.isFinite(atrRecent)&&Number.isFinite(atrBase)&&atrBase>0?atrRecent/atrBase:null;
  const momentumScore=avgDefined([
    Number.isFinite(roc4)?clamp(50+roc4*12):null,
    Number.isFinite(rsiSlope)?clamp(50+rsiSlope*4):null,
    Number.isFinite(atrExpansionRatio)?clamp(50+(atrExpansionRatio-1)*80):null,
    Number.isFinite(buyRatioScore)?buyRatioScore:null
  ],null);

  const pivHigh=latestHigh?.price??null;
  const bosUp=Number.isFinite(pivHigh)&&Number.isFinite(currentPrice)&&currentPrice>pivHigh;
  const hl=Number.isFinite(lastRiseLow?.price)&&Number.isFinite(currentPrice)&&currentPrice>lastRiseLow.price;
  const structureScore=avgDefined([
    Number.isFinite(pivHigh)&&Number.isFinite(currentPrice)?clamp(50+(currentPrice-pivHigh)/Math.max(Math.abs(pivHigh),1e-12)*500):null,
    hl?72:null,
    bullishDivergence?84:null,
    bosUp?95:null
  ],50);

  const mtfScores=[];
  for(const tf of ['4h','1h']){
    const xs=(series?.[tf]||[]).filter(c=>c?.closed!==false&&Number.isFinite(Number(c?.close))).map(c=>Number(c.close));
    if(xs.length>=55){
      const e20v=ema(xs,20),e50v=ema(xs,50),p=xs.at(-1);
      mtfScores.push(p>e20v&&e20v>=e50v?90:p>e20v?72:p>e50v?58:28);
    }
  }
  if(Number.isFinite(structureScore))mtfScores.push(structureScore);
  const mtfAlignmentScore=avgDefined(mtfScores,null);

  const bottomAlgorithmScore=avgDefined([
    Number.isFinite(rsiScore)?rsiScore:null,
    Number.isFinite(stochasticScore)?stochasticScore:null,
    Number.isFinite(obvScore)?obvScore:null,
    Number.isFinite(volumePriceDivergence)?volumePriceDivergence:null,
    Number.isFinite(emaReclaim)?emaReclaim:null,
    Number.isFinite(wyckoffScore)?wyckoffScore:null,
    Number.isFinite(vwapScore)?vwapScore:null,
    Number.isFinite(structureScore)?structureScore:null,
    Number.isFinite(buyRatioScore)?buyRatioScore:null,
    Number.isFinite(orderbookImbalanceScore)?orderbookImbalanceScore:null,
    Number.isFinite(whaleScore)?whaleScore:null,
    Number.isFinite(exhaustionScore)?exhaustionScore:null,
    Number.isFinite(squeezeScore)?squeezeScore:null,
    Number.isFinite(momentumScore)?momentumScore:null,
    Number.isFinite(mtfAlignmentScore)?mtfAlignmentScore:null
  ],null);
  return {
    source:'BINANCE_PUBLIC_REST',
    closed_candles_only:true,
    window_candles_15m:last24.length,
    current_price:Number.isFinite(currentPrice)?currentPrice:null,
    high_24h:Number.isFinite(high24h)?high24h:null,
    low_24h:Number.isFinite(low24h)?low24h:null,
    range_position_pct:Number.isFinite(rangePositionPct)?Math.max(0,Math.min(100,rangePositionPct)):null,
    last_rise:{
      high:Number.isFinite(lastRiseHigh?.price)?lastRiseHigh.price:null,
      high_time:Number.isFinite(lastRiseHigh?.time)?lastRiseHigh.time:null,
      low:Number.isFinite(lastRiseLow?.price)?lastRiseLow.price:null,
      low_time:Number.isFinite(lastRiseLow?.time)?lastRiseLow.time:null,
      rise_pct:Number.isFinite(lastRisePct)?lastRisePct:null,
      drawdown_from_high_pct:Number.isFinite(drawdownFromLastRiseHighPct)?drawdownFromLastRiseHighPct:null,
      recovery_from_low_pct:Number.isFinite(recoveryFromLastRiseLowPct)?recoveryFromLastRiseLowPct:null
    },
    algorithms:{
      rsi14:{value:Number.isFinite(currentRsi)?currentRsi:null,score:Number.isFinite(rsiScore)?rsiScore:null,bullish_divergence:bullishDivergence},
      stochastic14:{k:Number.isFinite(stochK)?stochK:null,score:Number.isFinite(stochasticScore)?stochasticScore:null},
      obv_accumulation:{score:Number.isFinite(obvScore)?obvScore:null},
      volume_price_divergence:{score:Number.isFinite(volumePriceDivergence)?volumePriceDivergence:null,rvol_ratio:Number.isFinite(rvolRatio)?rvolRatio:null},
      ema20_50_reclaim:{score:Number.isFinite(emaReclaim)?emaReclaim:null,ema20:Number.isFinite(ema20_1h)?ema20_1h:null,ema50:Number.isFinite(ema50_1h)?ema50_1h:null},
      wyckoff_spring:{score:wyckoffScore,spring_confirmed:spring},
      vwap_position:{score:Number.isFinite(vwapScore)?vwapScore:null,vwap:Number.isFinite(vwap)?vwap:null},
      price_structure:{score:Number.isFinite(structureScore)?structureScore:null,break_of_structure:bosUp,higher_low:hl},
      taker_flow:{buy_ratio:Number.isFinite(recentBuyRatio)?recentBuyRatio:null,previous_buy_ratio:Number.isFinite(prevBuyRatio)?prevBuyRatio:null,score:Number.isFinite(buyRatioScore)?buyRatioScore:null},
      orderbook_pressure:{imbalance:Number.isFinite(orderbookImbalance)?orderbookImbalance:null,score:Number.isFinite(orderbookImbalanceScore)?orderbookImbalanceScore:null,bid_depth:Number.isFinite(bidDepthBook)?bidDepthBook:null,ask_depth:Number.isFinite(askDepthBook)?askDepthBook:null},
      whale_pressure:{score:Number.isFinite(whaleScore)?whaleScore:null,bid_wall_share:Number.isFinite(largestBidShare)?largestBidShare:null,ask_wall_share:Number.isFinite(largestAskShare)?largestAskShare:null,bid_wall_distance_pct:Number.isFinite(nearestBidWallPct)?nearestBidWallPct:null,ask_wall_distance_pct:Number.isFinite(nearestAskWallPct)?nearestAskWallPct:null,heuristic:true},
      sell_exhaustion:{score:Number.isFinite(exhaustionScore)?exhaustionScore:null,down_volume_ratio:Number.isFinite(downVolTrend)?downVolTrend:null,lower_wick_avg:Number.isFinite(avgLowerWick)?avgLowerWick:null,hold_low_ratio:Number.isFinite(holdLow)?holdLow:null},
      squeeze:{score:Number.isFinite(squeezeScore)?squeezeScore:null,bb_width_ratio:Number.isFinite(bbWidthRatio)?bbWidthRatio:null,atr_contraction_ratio:Number.isFinite(atrContractionRatio)?atrContractionRatio:null,volume_dry_ratio:Number.isFinite(dryUpRatio)?dryUpRatio:null},
      momentum_awaken:{score:Number.isFinite(momentumScore)?momentumScore:null,roc4:Number.isFinite(roc4)?roc4:null,roc_prev4:Number.isFinite(rocPrev4)?rocPrev4:null,rsi_slope:Number.isFinite(rsiSlope)?rsiSlope:null,atr_ratio:Number.isFinite(atrExpansionRatio)?atrExpansionRatio:null},
      mtf_alignment:{score:Number.isFinite(mtfAlignmentScore)?mtfAlignmentScore:null}
    },
    metrics:{
      buying_pressure:Number.isFinite(buyRatioScore)?buyRatioScore:null,
      selling_exhaustion:Number.isFinite(exhaustionScore)?exhaustionScore:null,
      compression:Number.isFinite(squeezeScore)?squeezeScore:null,
      momentum:Number.isFinite(momentumScore)?momentumScore:null,
      structure:Number.isFinite(structureScore)?structureScore:null,
      whale_pressure:Number.isFinite(whaleScore)?whaleScore:null,
      orderbook_imbalance:Number.isFinite(orderbookImbalanceScore)?orderbookImbalanceScore:null,
      taker_buy_ratio:Number.isFinite(recentBuyRatio)?recentBuyRatio:null,
      mtf_alignment:Number.isFinite(mtfAlignmentScore)?mtfAlignmentScore:null,
      bos_up:bosUp,
      higher_low:hl,
      composite_algorithm_score:Number.isFinite(bottomAlgorithmScore)?bottomAlgorithmScore:null
    }
  };
}

function currentAdenMorningStartMs(now){
  const offsetMs=3*60*60*1000;
  const local=new Date(now+offsetMs);
  local.setUTCHours(4,0,0,0);
  let start=local.getTime()-offsetMs;
  if(start>now) start-=24*60*60*1000;
  return start;
}

export function scorePreMoveComponents(components={}) {
  // Only normalized 0-100 component scores belong in the composite. Raw ratios
  // (volume acceleration, taker-buy share, candle close location) are evidence
  // used by hard gates and must never be averaged as though they were scores.
  return avgDefined([
    components.calm,
    components.acceleration,
    components.relative_strength,
    components.low_reclaim,
    components.resistance_proximity,
    components.squeeze,
    components.structure,
    components.buying_pressure,
    components.whale_pressure
  ],45);
}

export function buildPreMoveContext(series,ticker,now,bottomContext=null,{marketMedianReturn=null,btcReturn=null}={}){
  const raw15=Array.isArray(series?.['15m'])?series['15m']:[];
  const closed15=raw15.filter(c=>c?.closed===true&&Number.isFinite(Number(c?.closeTime))&&Number(c.closeTime)<=now&&
    Number.isFinite(Number(c?.open))&&Number.isFinite(Number(c?.close))&&Number.isFinite(Number(c?.high))&&Number.isFinite(Number(c?.low))&&
    Number.isFinite(Number(c?.volume)));
  const sessionStartMs=currentAdenMorningStartMs(now);
  const session=closed15.filter(c=>Number(c.closeTime)>=sessionStartMs);
  const first=session[0]||null;
  const current=Number(ticker?.lastPrice);
  const sessionOpen=Number(first?.open);
  const sessionHigh=session.length?Math.max(...session.map(x=>Number(x.high))):null;
  const sessionLow=session.length?Math.min(...session.map(x=>Number(x.low))):null;
  const sessionRange=Number.isFinite(sessionHigh)&&Number.isFinite(sessionLow)&&sessionHigh>sessionLow?sessionHigh-sessionLow:null;
  const sessionReturn=Number.isFinite(current)&&sessionOpen>0?(current-sessionOpen)/sessionOpen*100:null;
  const sessionPosition=Number.isFinite(current)&&Number.isFinite(sessionLow)&&sessionRange>0?(current-sessionLow)/sessionRange*100:null;

  // Keep the rolling momentum window independent from the session anchor.
  // At 04:15–04:45 Asia/Aden, a session-only window would contain only 1–3
  // closed bars and falsely mark evidence incomplete. Use the latest closed
  // market bars for flow/price acceleration, while sessionReturn remains
  // anchored exclusively to the first candle after the 04:00 local boundary.
  const recentCount=Math.min(4,closed15.length);
  const late4=closed15.slice(-recentCount);
  const previousToLate=closed15.filter(c=>Number(c.closeTime)<Number(late4[0]?.closeTime));
  const early4=previousToLate.slice(-late4.length);
  const base8=previousToLate.slice(0,Math.max(0,previousToLate.length-early4.length)).slice(-8);
  const avgVol=rows=>rows.length?mean(rows.map(x=>Number(x.volume))):null;
  const avgTrades=rows=>rows.length&&rows.every(x=>x.tradeCount!==null&&x.tradeCount!==undefined&&Number.isFinite(Number(x.tradeCount)))
    ?mean(rows.map(x=>Number(x.tradeCount))):null;
  const earlyVol=avgVol(early4),lateVol=avgVol(late4),baseVol=avgVol(base8);
  const volumeAccel=Number.isFinite(lateVol)&&Number.isFinite(baseVol)&&baseVol>0?lateVol/baseVol:null;
  const earlyTrades=avgTrades(early4),lateTrades=avgTrades(late4),baseTrades=avgTrades(base8);
  const tradeAccel=Number.isFinite(lateTrades)&&Number.isFinite(baseTrades)&&baseTrades>0?lateTrades/baseTrades:null;
  const takerRatio=rows=>{
    const vol=rows.reduce((s,x)=>s+Math.max(0,Number(x.volume)||0),0);
    const buy=rows.reduce((s,x)=>s+Math.max(0,Number(x.takerBuyBaseVolume)||0),0);
    return vol>0?buy/vol:null;
  };
  const earlyBuy=takerRatio(early4),lateBuy=takerRatio(late4),baseBuy=takerRatio(base8);
  const takerAcceleration=Number.isFinite(lateBuy)&&Number.isFinite(baseBuy)?lateBuy-baseBuy:null;
  const closeLocationRows=late4.map(x=>{
    const high=Number(x.high),low=Number(x.low),close=Number(x.close);
    return Number.isFinite(high)&&Number.isFinite(low)&&Number.isFinite(close)&&high>low
      ?(close-low)/(high-low):null;
  });
  const meanCloseLocation=closeLocationRows.length===late4.length&&closeLocationRows.every(Number.isFinite)
    ?mean(closeLocationRows):null;
  const earlyWindowOpen=Number(early4[0]?.open),earlyWindowClose=Number(early4.at(-1)?.close);
  const lateWindowOpen=Number(late4[0]?.open),lateWindowClose=Number(late4.at(-1)?.close);
  const earlyWindowReturn=Number.isFinite(earlyWindowOpen)&&earlyWindowOpen>0&&Number.isFinite(earlyWindowClose)
    ?(earlyWindowClose-earlyWindowOpen)/earlyWindowOpen*100:null;
  const lateWindowReturn=Number.isFinite(lateWindowOpen)&&lateWindowOpen>0&&Number.isFinite(lateWindowClose)
    ?(lateWindowClose-lateWindowOpen)/lateWindowOpen*100:null;
  const priceAcceleration=Number.isFinite(lateWindowReturn)&&Number.isFinite(earlyWindowReturn)
    ?lateWindowReturn-earlyWindowReturn:null;

  const calmScore=Number.isFinite(sessionReturn)
    ? sessionReturn<=3?100
      : sessionReturn<=6?88
      : sessionReturn<=9?68
      : sessionReturn<=12?45
      : sessionReturn<=18?20
      : 5
    : 30;
  const accelerationScore=avgDefined([
    Number.isFinite(volumeAccel)?clamp(50+(volumeAccel-1)*75):null,
    Number.isFinite(takerAcceleration)?clamp(50+takerAcceleration*520):null,
    Number.isFinite(priceAcceleration)?clamp(50+priceAcceleration*28):null
  ],45);
  const relativeReturn=Number.isFinite(sessionReturn)&&Number.isFinite(marketMedianReturn)?sessionReturn-marketMedianReturn:null;
  const relativeStrengthScore=Number.isFinite(relativeReturn)
    ? clamp(50+relativeReturn*18) : Number.isFinite(btcReturn)&&Number.isFinite(sessionReturn) ? clamp(50+(sessionReturn-btcReturn)*18) : 50;
  const lowReclaimScore=Number.isFinite(sessionPosition)
    ? sessionPosition>=15&&sessionPosition<=70 ? 78
      : sessionPosition<15 ? 58
      : sessionPosition<=85 ? 70
      : 40
    : 45;
  const bottomSnapshot=bottomContext || {};
  const resistance=Number(bottomSnapshot?.last_rise?.high);
  const resistanceDistancePct=Number.isFinite(current)&&current>0&&resistance>current
    ? (resistance-current)/current*100 : resistance>0&&current>=resistance ? 0 : null;
  const resistanceProximityScore=Number.isFinite(resistanceDistancePct)
    ? resistanceDistancePct<=2?92
      : resistanceDistancePct<=5?82
      : resistanceDistancePct<=9?65
      : 42
    : 48;
  const optionalMetric=value=>{
    if(value===null||value===undefined||(typeof value==='string'&&value.trim()===''))return null;
    const n=Number(value);
    return Number.isFinite(n)?n:null;
  };
  const squeeze=optionalMetric(bottomSnapshot?.metrics?.compression);
  const structure=optionalMetric(bottomSnapshot?.metrics?.structure);
  const buyPressure=optionalMetric(bottomSnapshot?.metrics?.buying_pressure);
  const whalePressure=optionalMetric(bottomSnapshot?.metrics?.whale_pressure);
  const dataQuality=optionalMetric(ticker?.dataQuality);
  const coreEvidence={
    volume_acceleration:volumeAccel,
    trade_acceleration:tradeAccel,
    taker_buy_ratio:lateBuy,
    taker_buy_acceleration:takerAcceleration,
    mean_close_location:meanCloseLocation,
    one_hour_return_pct:lateWindowReturn,
    compression:squeeze,
    structure,
    buying_pressure:buyPressure
  };
  const missingCoreEvidence=Object.entries(coreEvidence)
    .filter(([,value])=>!Number.isFinite(value))
    .map(([name])=>name);
  if(session.length<1)missingCoreEvidence.push('one_closed_session_candle_for_session_anchor');
  if(late4.length<2)missingCoreEvidence.push('two_recent_closed_candles');
  if(early4.length<late4.length)missingCoreEvidence.push('preceding_closed_window');
  if(base8.length<4)missingCoreEvidence.push('four_baseline_closed_candles');
  const evidenceComplete=missingCoreEvidence.length===0;
  const flowTransitionConfirmed=evidenceComplete&&
    volumeAccel>=1.12&&tradeAccel>=1.05&&lateBuy>=0.53&&
    takerAcceleration>=0.01&&meanCloseLocation>=0.54;
  const priceWindowValid=evidenceComplete&&lateWindowReturn>=0.15&&lateWindowReturn<=4.5;
  const structureConfirmed=evidenceComplete&&
    Number.isFinite(squeeze)&&squeeze>=55&&Number.isFinite(structure)&&structure>=60&&
    Number.isFinite(buyPressure)&&buyPressure>=60;
  // Alternative high-activity lane: a real expansion can leave the compression phase
  // before the main move, so do not require a high squeeze score when independent
  // closed-candle buyer flow, activity, price window and structure are all strong.
  // This lane is materially stricter than normal watch: weak buyer flow, a poor close,
  // weak structure/pressure, a negative session or an extended session cannot pass.
  const flowLedExpansionConfirmed=evidenceComplete&&flowTransitionConfirmed&&priceWindowValid&&
    Number.isFinite(sessionReturn)&&sessionReturn>=0&&sessionReturn<=4.5&&
    Number.isFinite(volumeAccel)&&volumeAccel>=1.75&&
    Number.isFinite(tradeAccel)&&tradeAccel>=1.15&&
    Number.isFinite(lateBuy)&&lateBuy>=0.60&&
    Number.isFinite(takerAcceleration)&&takerAcceleration>=0.05&&
    Number.isFinite(meanCloseLocation)&&meanCloseLocation>=0.60&&
    Number.isFinite(structure)&&structure>=70&&
    Number.isFinite(buyPressure)&&buyPressure>=75;
  const structureGatePassed=structureConfirmed||flowLedExpansionConfirmed;

  const preMoveScore=avgDefined([
    calmScore,
    accelerationScore,
    relativeStrengthScore,
    lowReclaimScore,
    resistanceProximityScore,
    Number.isFinite(squeeze)?squeeze:null,
    Number.isFinite(structure)?structure:null,
    Number.isFinite(buyPressure)?buyPressure:null,
    Number.isFinite(whalePressure)?whalePressure:null
  ],45);

  // Align the hard no-chase gate with the score's declining calmness above 9% session gain.
  const alreadyMoved=(Number.isFinite(sessionReturn)&&sessionReturn>9)||(Number(ticker?.priceChange24h)>20);
  const earlyConditions=flowTransitionConfirmed&&priceWindowValid&&structureGatePassed&&
    Number.isFinite(sessionReturn)&&sessionReturn>=0&&sessionReturn<=6;
  const stage=alreadyMoved?'ALREADY_MOVED':
    !earlyConditions?'NO_SETUP':
    preMoveScore>=82&&sessionReturn<=4.5?'READY':
    preMoveScore>=72?'EARLY_WAKE':
    preMoveScore>=62?'QUIET_BUILD':
    'NO_SETUP';

  const reasons=[];
  if(Number.isFinite(volumeAccel)&&volumeAccel>=1.12) reasons.push('VOLUME_ACCELERATING');
  if(Number.isFinite(tradeAccel)&&tradeAccel>=1.05) reasons.push('TRADE_COUNT_ACCELERATING');
  if(Number.isFinite(takerAcceleration)&&takerAcceleration>=0.01) reasons.push('TAKER_BUY_ACCELERATING');
  if(Number.isFinite(meanCloseLocation)&&meanCloseLocation>=0.54) reasons.push('BUYERS_HOLDING_CANDLE_CLOSES');
  if(flowTransitionConfirmed&&priceWindowValid&&structureGatePassed) reasons.push('EARLY_FLOW_TRANSITION_CONFIRMED');
  if(flowLedExpansionConfirmed) reasons.push('FLOW_LED_EXPANSION_CONFIRMED_WITHOUT_COMPRESSION');
  if(Number.isFinite(relativeReturn)&&relativeReturn>=1) reasons.push('RELATIVE_STRENGTH');
  if(Number.isFinite(squeeze)&&squeeze>=65) reasons.push('COMPRESSION');
  if(structure>=65) reasons.push('STRUCTURE_IMPROVING');
  if(Number.isFinite(whalePressure)&&whalePressure>=70) reasons.push('BID_WALL_PRESSURE');
  if(Number.isFinite(sessionReturn)&&sessionReturn<=6) reasons.push('NOT_EXTENDED');
  if(alreadyMoved) reasons.push('ALREADY_EXTENDED');
  if(Number.isFinite(resistanceDistancePct)&&resistanceDistancePct<=5) reasons.push('RESISTANCE_NEAR');

  return {
    timezone:'Asia/Aden',
    window:'04:00 local → latest closed candle',
    session_start:new Date(sessionStartMs).toISOString(),
    session_close:Number.isFinite(Number(session.at(-1)?.closeTime))?Number(session.at(-1).closeTime):null,
    session_candle_count:session.length,
    recent_candle_count:late4.length,
    prior_window_candle_count:early4.length,
    baseline_candle_count:base8.length,
    evidence_complete:evidenceComplete,
    flow_transition_confirmed:flowTransitionConfirmed,
    price_window_valid:priceWindowValid,
    structure_confirmed:structureConfirmed,
    flow_led_expansion_confirmed:flowLedExpansionConfirmed,
    structure_gate_passed:structureGatePassed,
    missing_evidence:[...new Set(missingCoreEvidence)],
    current_price:Number.isFinite(current)?current:null,
    session_open:Number.isFinite(sessionOpen)?sessionOpen:null,
    session_high:Number.isFinite(sessionHigh)?sessionHigh:null,
    session_low:Number.isFinite(sessionLow)?sessionLow:null,
    session_return_pct:Number.isFinite(sessionReturn)?sessionReturn:null,
    session_position_pct:Number.isFinite(sessionPosition)?clamp(sessionPosition):null,
    previous_window_return_pct:Number.isFinite(earlyWindowReturn)?earlyWindowReturn:null,
    one_hour_return_pct:Number.isFinite(lateWindowReturn)?lateWindowReturn:null,
    late_window_return_pct:Number.isFinite(lateWindowReturn)?lateWindowReturn:null,
    price_acceleration_pct:Number.isFinite(priceAcceleration)?priceAcceleration:null,
    volume_acceleration:Number.isFinite(volumeAccel)?volumeAccel:null,
    trade_acceleration:Number.isFinite(tradeAccel)?tradeAccel:null,
    mean_close_location:Number.isFinite(meanCloseLocation)?meanCloseLocation:null,
    taker_buy_ratio:Number.isFinite(lateBuy)?lateBuy:null,
    taker_buy_acceleration:Number.isFinite(takerAcceleration)?takerAcceleration:null,
    market_median_return_pct:Number.isFinite(marketMedianReturn)?marketMedianReturn:null,
    relative_strength_vs_market_pct:Number.isFinite(relativeReturn)?relativeReturn:null,
    relative_strength_vs_btc_pct:Number.isFinite(btcReturn)&&Number.isFinite(sessionReturn)?sessionReturn-btcReturn:null,
    resistance_distance_pct:Number.isFinite(resistanceDistancePct)?resistanceDistancePct:null,
    score:Number.isFinite(preMoveScore)?Math.round(clamp(preMoveScore)*10)/10:null,
    stage,
    already_moved:alreadyMoved,
    reasons:[...new Set(reasons)],
    components:{
      calm:Number.isFinite(calmScore)?calmScore:null,
      acceleration:Number.isFinite(accelerationScore)?accelerationScore:null,
      volume_acceleration:Number.isFinite(volumeAccel)?volumeAccel:null,
      trade_acceleration:Number.isFinite(tradeAccel)?tradeAccel:null,
      taker_buy_ratio:Number.isFinite(lateBuy)?lateBuy:null,
      taker_buy_acceleration:Number.isFinite(takerAcceleration)?takerAcceleration:null,
      mean_close_location:Number.isFinite(meanCloseLocation)?meanCloseLocation:null,
      relative_strength:Number.isFinite(relativeStrengthScore)?relativeStrengthScore:null,
      low_reclaim:lowReclaimScore,
      resistance_proximity:resistanceProximityScore,
      squeeze:Number.isFinite(squeeze)?squeeze:null,
      structure:Number.isFinite(structure)?structure:null,
      buying_pressure:Number.isFinite(buyPressure)?buyPressure:null,
      whale_pressure:Number.isFinite(whalePressure)?whalePressure:null
    },
    closed_candles_only:true
  };
}

export function aggregateClosed15mIntoHourly(candles, now=Date.now()) {
  const step=15*60*1000, hour=60*60*1000;
  const rows=(Array.isArray(candles)?candles:[]).filter(c=>{
    const open=Number(c?.openTime),close=Number(c?.closeTime);
    return c?.closed===true&&Number.isFinite(open)&&Number.isFinite(close)&&close<=now&&close===open+step-1&&
      Number.isFinite(Number(c?.open))&&Number.isFinite(Number(c?.high))&&Number.isFinite(Number(c?.low))&&
      Number.isFinite(Number(c?.close))&&Number.isFinite(Number(c?.volume));
  }).sort((a,b)=>Number(a.openTime)-Number(b.openTime));
  const grouped=new Map();
  for(const row of rows){
    const open=Number(row.openTime),hourStart=Math.floor(open/hour)*hour,offset=open-hourStart;
    if(offset<0||offset>=hour||offset%step!==0)continue;
    if(!grouped.has(hourStart))grouped.set(hourStart,[]);
    grouped.get(hourStart).push(row);
  }
  const hourly=[];
  for(const [hourStart,group] of [...grouped.entries()].sort((a,b)=>a[0]-b[0])){
    group.sort((a,b)=>Number(a.openTime)-Number(b.openTime));
    if(group.length!==4)continue;
    let complete=true;
    for(let i=0;i<4;i++){
      const expectedOpen=hourStart+i*step;
      if(Number(group[i]?.openTime)!==expectedOpen||Number(group[i]?.closeTime)!==expectedOpen+step-1||group[i]?.closed!==true){complete=false;break;}
    }
    if(!complete)continue;
    const nums=key=>group.map(c=>Number(c?.[key]));
    const sum=key=>{const values=nums(key);return values.every(Number.isFinite)?values.reduce((a,b)=>a+b,0):null;};
    const sourceTimes=group.map(c=>Number(c.sourceTime??c.receivedAt)).filter(Number.isFinite);
    const time=sourceTimes.length?Math.max(...sourceTimes):null;
    hourly.push({openTime:hourStart,closeTime:hourStart+hour-1,open:Number(group[0].open),
      high:Math.max(...nums('high')),low:Math.min(...nums('low')),close:Number(group[3].close),
      volume:sum('volume'),quoteVolume:sum('quoteVolume'),tradeCount:sum('tradeCount'),
      takerBuyBaseVolume:sum('takerBuyBaseVolume'),takerBuyQuoteVolume:sum('takerBuyQuoteVolume'),
      closed:true,source:'BINANCE_PUBLIC_REST_AGGREGATED_15M',sourceTime:time,receivedAt:time,
      derived_from_timeframe:'15m',constituent_candles:4});
  }
  return hourly;
}

export function buildPreMoveTargetPlan(candles,ticker={},now=Date.now()){
  const rows=(Array.isArray(candles)?candles:[]).filter(c=>c?.closed===true&&
    Number.isFinite(Number(c?.closeTime))&&Number(c.closeTime)<=now&&
    Number.isFinite(Number(c?.open))&&Number.isFinite(Number(c?.high))&&Number.isFinite(Number(c?.low))&&
    Number.isFinite(Number(c?.close))&&Number(c.low)>0&&Number(c.close)>0)
    .sort((a,b)=>Number(a.openTime)-Number(b.openTime));
  const entry=Number(ticker?.lastPrice);
  const fail=code=>({method:'ATR_15M_RISK_REWARD_V2',valid:false,actionable:false,status:'WATCH_ONLY_ESTIMATE',
    reference_price:Number.isFinite(entry)&&entry>0?entry:null,target_1_price:null,target_2_price:null,
    invalidation_price:null,risk_pct:null,target_1_rr:null,target_2_rr:null,reward_risk_ok:false,
    reason_codes:[code],price_basis:'LAST_TICKER_PRICE_AT_SCAN',paper_only:true,not_guaranteed:true,closed_candles_only:true});
  if(rows.length<48)return fail('TARGET_PLAN_NEEDS_48_CLOSED_15M_CANDLES');
  if(!(entry>0&&Number.isFinite(entry)))return fail('TARGET_PLAN_INVALID_REFERENCE_PRICE');
  const tr=[];
  for(let i=Math.max(1,rows.length-14);i<rows.length;i++){
    const c=rows[i],prevClose=Number(rows[i-1].close),high=Number(c.high),low=Number(c.low);
    const value=Math.max(high-low,Math.abs(high-prevClose),Math.abs(low-prevClose));
    if(Number.isFinite(value)&&value>0)tr.push(value);
  }
  const atr=tr.length?tr.reduce((a,b)=>a+b,0)/tr.length:null;
  if(!(Number.isFinite(atr)&&atr>0))return fail('TARGET_PLAN_ATR_UNAVAILABLE');
  const recent=rows.slice(-8),support=Math.min(...recent.map(c=>Number(c.low)).filter(Number.isFinite));
  if(!(Number.isFinite(support)&&support>0))return fail('TARGET_PLAN_SUPPORT_UNAVAILABLE');
  const invalidation=Math.min(support-atr*0.15,entry-atr*0.8),risk=entry-invalidation,riskPct=risk/entry*100;
  const pivots=rows.slice(-96),resistances=[];
  for(let i=1;i<pivots.length-1;i++){const h=Number(pivots[i].high);
    if(Number.isFinite(h)&&h>entry*1.0005&&h>=Number(pivots[i-1].high)&&h>=Number(pivots[i+1].high))resistances.push(h);}
  const high24=Number(ticker?.highPrice24h);
  if(Number.isFinite(high24)&&high24>entry*1.0005)resistances.push(high24);
  const resistance=resistances.length?Math.min(...resistances):null;
  const raw1=entry+1.25*risk,raw2=entry+2*risk;
  // A nearby resistance must not pull target 1 back below entry and silently
  // reject an otherwise valid early setup. When resistance leaves less than 1R
  // of clear room, target 1 becomes a conditional projection after a confirmed breakout.
  const conservativeResistanceTarget=Number.isFinite(resistance)?resistance-0.1*atr:null;
  const target1RequiresBreakout=Number.isFinite(resistance)&&
    !(Number.isFinite(conservativeResistanceTarget)&&conservativeResistanceTarget>=entry+risk);
  const target1=Number.isFinite(resistance)
    ?target1RequiresBreakout?Math.max(raw1,resistance+0.1*atr):Math.min(raw1,conservativeResistanceTarget)
    :raw1;
  const target2=Number.isFinite(resistance)
    ?Math.max(raw2,target1+0.5*risk,resistance+0.5*atr)
    :Math.max(raw2,target1+0.5*risk);
  const target1RR=Number.isFinite(target1)&&target1>entry?(target1-entry)/risk:null;
  const target2RR=Number.isFinite(target2)&&target2>entry?(target2-entry)/risk:null;
  const valid=Number.isFinite(invalidation)&&invalidation>0&&risk>0&&Number.isFinite(target1)&&target1>entry&&Number.isFinite(target2)&&target2>target1&&Number.isFinite(riskPct);
  const rewardRiskOk=valid&&Number.isFinite(target1RR)&&target1RR>=1&&Number.isFinite(target2RR)&&target2RR>=1.5&&riskPct>=0.2&&riskPct<=4.5;
  const reasons=[];
  if(target1RequiresBreakout)reasons.push('TARGET_1_CONDITIONAL_ON_RESISTANCE_BREAKOUT');
  if(riskPct<0.2||riskPct>4.5)reasons.push('RISK_DISTANCE_OUTSIDE_ALLOWED_RANGE');
  if(!rewardRiskOk)reasons.push('TARGET_REWARD_RISK_NOT_CONFIRMED');
  return {method:'ATR_15M_RISK_REWARD_V2',valid,actionable:false,status:'WATCH_ONLY_ESTIMATE',reference_price:entry,
    atr_15m:atr,atr_15m_pct:atr/entry*100,support_price:support,resistance_price:Number.isFinite(resistance)?resistance:null,
    invalidation_price:invalidation,risk_pct:riskPct,target_1_price:target1,
    target_1_requires_resistance_breakout:target1RequiresBreakout,
    target_2_price:target2,target_1_rr:target1RR,target_2_rr:target2RR,reward_risk_ok:rewardRiskOk,
    reason_codes:[...new Set(reasons)],price_basis:'LAST_TICKER_PRICE_AT_SCAN',closed_candles_used:rows.length,
    closed_candles_only:true,paper_only:true,not_guaranteed:true};
}
export function rankPreMoveTickerRows(tickers,symbols,{
  minQuoteVolume24h=MARKET_RADAR_DEFAULTS.minQuoteVolume24h,
  limit=30,rotationOffset=0,activitySignals=null,pinnedFraction=0.20,activityPriorityLimit=null,
  lowVolumeWatchRotationOffset=0
}={}){
  const allowed=new Set(symbols.map(x=>x.symbol));
  // Discovery is intentionally broader than the final alert liquidity gate. A
  // live, active Spot pair below the alert volume floor must still get a turn in
  // the rotating deep scan; liquidity remains a separate hard gate downstream.
  const discoveryVolumeFloor=Math.max(1,Math.min(Number(minQuoteVolume24h)||100000,100000));
  const ranked=(Array.isArray(tickers)?tickers:[])
    .map(x=>normalizeTickerRow(x,symbols[0]?.quoteAsset||'USDT'))
    .filter(Boolean)
    .filter(x=>allowed.has(x.symbol)&&(x.symbol==='BTCUSDT'||isSpotMonitorCandidateSymbol(x.symbol))&&(x.quoteVolume24h>0||x.tradeCount24h>0))
    .map(x=>{
      const change=Math.abs(x.priceChange24h);
      // A modestly active coin is more useful than a dead flat coin, but late movers
      // must lose priority. This is discovery ranking only; closed-candle gates decide signals.
      const calm=change<=2?82:change<=6?100:change<=10?76:change<=15?45:change<=20?20:5;
      const high=Number(x.highPrice24h),low=Number(x.lowPrice24h),price=Number(x.lastPrice);
      const rangePosition=Number.isFinite(high)&&Number.isFinite(low)&&high>low&&Number.isFinite(price)
        ?Math.max(0,Math.min(100,(price-low)/(high-low)*100)):50;
      const basePosition=rangePosition<=75?100-Math.abs(rangePosition-48)*0.65:Math.max(15,70-(rangePosition-75)*2.2);
      const activity=activitySignals?.get?.(x.symbol)??activitySignals?.[x.symbol]??null;
      const activityScore=clamp(Number(activity?.score)||0,0,20);
      const baseScore=
        logNorm(x.quoteVolume24h,discoveryVolumeFloor,Math.max(discoveryVolumeFloor*1000,x.quoteVolume24h))*0.35+
        logNorm(x.tradeCount24h,100,Math.max(1000000,x.tradeCount24h))*0.20+
        calm*0.25+
        clamp(basePosition)*0.20;
      return {...x,
        asset_class:isTokenizedSecurityCandidateSymbol(x.symbol)?'TOKENIZED_SECURITY':'CRYPTO',
        tokenized_security:isTokenizedSecurityCandidateSymbol(x.symbol),
        pre_move_discovery_score:baseScore+activityScore,
        pre_move_base_discovery_score:baseScore,
        pre_move_activity_score:activityScore,
        ticker_activity:activityScore>0?activity:null,
        pre_move_range_position_pct:Math.round(rangePosition*10)/10};
    })
    .sort((a,b)=>b.pre_move_discovery_score-a.pre_move_discovery_score||b.quoteVolume24h-a.quoteVolume24h||a.symbol.localeCompare(b.symbol));
  const take=Math.max(1,Math.trunc(Number(limit)||30));
  let activitySymbols=new Set();
  let lowVolumeWatchSymbols=new Set();
  let lowVolumeWatchRotationPoolSize=0;
  let lowVolumeWatchRotationAdvanceCount=0;
  let lowVolumeWatchRotationSelectedSymbol=null;
  const makeResult=(rows,rotationAdvance=0)=>{
    const result=rows.slice(0,take).map(row=>({
      ...row,
      ticker_activity_priority_selected:activitySymbols.has(row.symbol),
      low_volume_watch_priority_selected:lowVolumeWatchSymbols.has(row.symbol)
    }));
    // Non-enumerable metadata keeps cursor diagnostics out of market rows/API payloads.
    Object.defineProperties(result,{
      rotation_advance_count:{value:rotationAdvance,enumerable:false},
      low_volume_watch_rotation_pool_size:{value:lowVolumeWatchRotationPoolSize,enumerable:false},
      low_volume_watch_rotation_advance_count:{value:lowVolumeWatchRotationAdvanceCount,enumerable:false},
      low_volume_watch_rotation_selected_symbol:{value:lowVolumeWatchRotationSelectedSymbol,enumerable:false}
    });
    return result;
  };
  if(ranked.length<=take)return makeResult(ranked,0);
  // Keep only the highest-ranked 10–20% pinned. Reserve a bounded lane for
  // unusually strong live ticker-activity bursts so alphabetical rotation cannot
  // delay fast-emerging pairs until their next full-market turn.
  const pinnedShare=Number.isFinite(Number(pinnedFraction))
    ?Math.max(0,Math.min(0.50,Number(pinnedFraction))):0.20;
  const pinnedCount=Math.min(Math.ceil(take*pinnedShare),ranked.length);
  const pinned=ranked.slice(0,pinnedCount);
  const pinnedSymbols=new Set(pinned.map(x=>x.symbol));
  const defaultActivityPrioritySlots=Math.min(8,Math.floor(take*0.20));
  const requestedActivitySlots=activityPriorityLimit==null
    ?defaultActivityPrioritySlots
    :Math.max(0,Math.trunc(Number(activityPriorityLimit)||0));
  const activityCapacity=Math.max(0,Math.min(
    Math.floor(take/3),take-pinned.length-(ranked.length>take?1:0)
  ));
  const activityPrioritySlots=Math.min(requestedActivitySlots,activityCapacity);
  const compareActivity=(a,b)=>
    Number(b.pre_move_activity_score)-Number(a.pre_move_activity_score)||
    Number(b.ticker_activity?.volume_acceleration_ratio)-Number(a.ticker_activity?.volume_acceleration_ratio)||
    Number(b.ticker_activity?.trade_acceleration_ratio)-Number(a.ticker_activity?.trade_acceleration_ratio)||
    a.symbol.localeCompare(b.symbol);
  const activityCandidates=ranked.filter(x=>!pinnedSymbols.has(x.symbol)&&
    Number(x.pre_move_activity_score)>=3&&
    Number(x.ticker_activity?.volume_acceleration_ratio)>=1.35&&
    Number(x.ticker_activity?.trade_acceleration_ratio)>=1.30);
  // Reserve one existing activity slot for a rotating shortlist of strong, active
  // lower-volume pairs. Rotate only among the top four qualified candidates so
  // modestly weaker candidates are not mixed with the whole low-volume universe.
  // The independent 750k USD entry/liquidity threshold remains unchanged.
  const lowVolumeWatchPool=activityCandidates
    .filter(x=>Number(x.quoteVolume24h)>=PRE_MOVE_LOW_VOLUME_WATCH_PRIORITY_MIN_QUOTE_VOLUME&&
      Number(x.quoteVolume24h)<Number(minQuoteVolume24h))
    .sort(compareActivity)
    .slice(0,PRE_MOVE_LOW_VOLUME_WATCH_ROTATION_POOL_SIZE);
  lowVolumeWatchRotationPoolSize=lowVolumeWatchPool.length;
  const lowVolumeOffsetRaw=Math.trunc(Number(lowVolumeWatchRotationOffset)||0);
  const lowVolumeOffset=lowVolumeWatchPool.length
    ?((lowVolumeOffsetRaw%lowVolumeWatchPool.length)+lowVolumeWatchPool.length)%lowVolumeWatchPool.length
    :0;
  const lowVolumeWatchPriority=activityPrioritySlots>0&&lowVolumeWatchPool.length
    ?[lowVolumeWatchPool[lowVolumeOffset]]
    :[];
  lowVolumeWatchRotationSelectedSymbol=lowVolumeWatchPriority[0]?.symbol??null;
  lowVolumeWatchRotationAdvanceCount=lowVolumeWatchPriority.length?1:0;
  lowVolumeWatchSymbols=new Set(lowVolumeWatchPriority.map(x=>x.symbol));
  const remainingActivityPriority=activityCandidates
    .filter(x=>!lowVolumeWatchSymbols.has(x.symbol))
    .sort(compareActivity)
    .slice(0,Math.max(0,activityPrioritySlots-lowVolumeWatchPriority.length));
  const activityPriority=[...lowVolumeWatchPriority,...remainingActivityPriority];
  activitySymbols=new Set(activityPriority.map(x=>x.symbol));
  const rotateCount=Math.min(take-pinned.length-activityPriority.length,
    Math.max(0,ranked.length-pinned.length-activityPriority.length));
  if(rotateCount<=0)return makeResult([...pinned,...activityPriority],0);
  // Rotate over one stable alphabetical market ring, including pinned and
  // activity-priority symbols. Skip symbols already selected in this cycle, but
  // count every visited position so changing burst membership cannot reset or
  // overlap the next cursor slice.
  const rotationRing=[...ranked].sort((a,b)=>a.symbol.localeCompare(b.symbol));
  const offset=((Math.trunc(Number(rotationOffset)||0)%rotationRing.length)+rotationRing.length)%rotationRing.length;
  const rotatingRows=[];
  let rotationAdvance=0;
  while(rotatingRows.length<rotateCount&&rotationAdvance<rotationRing.length){
    const row=rotationRing[(offset+rotationAdvance)%rotationRing.length];
    rotationAdvance++;
    if(pinnedSymbols.has(row.symbol)||activitySymbols.has(row.symbol))continue;
    rotatingRows.push(row);
  }
  return makeResult([...pinned,...activityPriority,...rotatingRows],rotationAdvance);
}

/**
 * Builds non-notifying early-setup observations from fresh, closed-candle evidence.
 * These rows never qualify as actionable Pre-Move candidates by themselves; the
 * strict candidate path above remains unchanged. The purpose is to retain useful
 * near-misses for the UI without converting them into phone alerts.
 */
export function buildPreMoveWatchCandidates(rows,{
  minQuoteVolume24h=750000,
  minLiquidityQuality=60,
  minDataQuality=70,
  // Surface credible partial setups earlier for visual WATCH_EARLY review only.
  // This lane never qualifies an actionable candidate or a phone notification.
  minScore=40
}={}) {
  const out=[];
  const hardRisks=new Set([
    'ALREADY_EXTENDED','HIGH_RISK_PUMP','HIGH_RISK_DUMP','RECENT_FAKEOUT',
    'STALE_DATA','DATA_STALE','DATA_GAP','FUTURE_DATA','WIDE_SPREAD',
    'ORDERBOOK_UNAVAILABLE','HISTORICAL_FOLLOWTHROUGH_WEAK'
  ]);
  for(const x of (Array.isArray(rows)?rows:[])) {
    const p=x?.pre_move_context||{};
    const ds=x?.data_status||{};
    const quality=Number(x?.data_quality);
    const score=Number(p.score);
    const sessionReturn=Number(p.session_return_pct);
    const oneHourReturn=Number(p.one_hour_return_pct);
    const dailyChange=Number(x?.price_change_24h);
    const volume=Number(p.volume_acceleration);
    const trades=Number(p.trade_acceleration);
    const taker=Number(p.taker_buy_ratio);
    const takerDelta=Number(p.taker_buy_acceleration);
    const closeLocation=Number(p.mean_close_location);
    const squeeze=Number(p.components?.squeeze);
    const structure=Number(p.components?.structure);
    const buying=Number(p.components?.buying_pressure);
    const rawRelativeBtc=p.relative_strength_vs_btc_pct;
    const rawRelativeMarket=p.relative_strength_vs_market_pct;
    const relativeMarket=rawRelativeMarket!==null&&rawRelativeMarket!==undefined&&Number.isFinite(Number(rawRelativeMarket))
      ?Number(rawRelativeMarket):NaN;
    const relativeBtc=rawRelativeBtc!==null&&rawRelativeBtc!==undefined&&Number.isFinite(Number(rawRelativeBtc))
      ?Number(rawRelativeBtc)
      :relativeMarket;
    const quoteVolume=Number(x?.quote_volume_24h);
    const liquidityQuality=Number(x?.liquidity_quality);
    const tickerActivity=x?.ticker_activity&&typeof x.ticker_activity==='object'?x.ticker_activity:null;
    const tickerActivityScore=Number(tickerActivity?.score);
    const tickerActivityVolumeRatio=Number(tickerActivity?.volume_acceleration_ratio);
    const tickerActivityTradeRatio=Number(tickerActivity?.trade_acceleration_ratio);
    const tickerActivityFlowChecks=[
      taker>=0.52,
      takerDelta>=0.02,
      closeLocation>=0.52,
      Number(p.relative_strength_vs_market_pct)>=0.25
    ].filter(Boolean).length;
    const tickerWatchContract=PRE_MOVE_TICKER_ACTIVITY_WATCH_CONTRACT;
    const tickerActivityEarly=tickerActivityScore>=tickerWatchContract.scanner_activity_score_floor&&
      tickerActivityVolumeRatio>=tickerWatchContract.volume_acceleration_floor&&
      tickerActivityTradeRatio>=tickerWatchContract.trade_acceleration_floor&&
      ds.data_valid===true&&ds.data_stale!==true&&ds.stale!==true&&
      quality>=85&&Number(x?.liquidity_quality)>=75&&
      Number(x?.quote_volume_24h)>=minQuoteVolume24h&&
      Number.isFinite(dailyChange)&&dailyChange>=-5&&dailyChange<=4.5&&
      Number.isFinite(sessionReturn)&&sessionReturn>=-1.25&&sessionReturn<=4.5&&
      Number.isFinite(oneHourReturn)&&oneHourReturn>=-0.75&&oneHourReturn<=2.5&&
      score>=tickerWatchContract.min_score&&structure>=tickerWatchContract.min_structure_score&&
      tickerActivityFlowChecks>=tickerWatchContract.min_independent_flow_checks&&
      Number.isFinite(Number(tickerActivity?.observed_at))&&
      Number(tickerActivity.observed_at)<=Date.now()+5000&&
      Date.now()-Number(tickerActivity.observed_at)<=tickerWatchContract.max_activity_age_ms&&
      Number.isFinite(Number(tickerActivity?.baseline_age_ms))&&
      Number(tickerActivity.baseline_age_ms)>=0&&
      Number(tickerActivity.baseline_age_ms)<=tickerWatchContract.max_baseline_age_ms;
    const coreChecks=[
      volume>=1.12,
      trades>=1.05,
      taker>=0.53&&takerDelta>=0.01,
      closeLocation>=0.54,
      oneHourReturn>=-1.25&&oneHourReturn<=4.5
    ];
    const structureChecks=[squeeze>=55,structure>=60,buying>=60];
    // HYPE-like bases can show strong buyer absorption before volume/trade acceleration.
    // This narrow profile is revalidated by the API and push gate; it is never actionable.
    const compressedBuyerChecks=[
      squeeze>=45,structure>=60,buying>=90,taker>=0.65,takerDelta>=0.08,
      closeLocation>=0.55,Number.isFinite(relativeBtc)&&relativeBtc>=-0.25
    ].filter(Boolean).length;
    const compressedBuyerAbsorptionEarly=ds.data_valid===true&&ds.data_stale!==true&&ds.stale!==true&&
      quality>=95&&liquidityQuality>=85&&quoteVolume>=minQuoteVolume24h&&
      Number.isFinite(dailyChange)&&dailyChange>=-5&&dailyChange<=5&&
      Number.isFinite(sessionReturn)&&sessionReturn>=-1.5&&sessionReturn<=3.5&&
      Number.isFinite(oneHourReturn)&&oneHourReturn>=-0.5&&oneHourReturn<=2.5&&
      score>=70&&volume>=0.25&&trades>=0.5&&
      taker>=0.65&&takerDelta>=0.08&&closeLocation>=0.55&&
      Number.isFinite(relativeBtc)&&relativeBtc>=-0.25&&
      squeeze>=45&&structure>=60&&buying>=90&&compressedBuyerChecks===7;
    const strongBuyerChecks=[
      volume>=0.50,trades>=0.75,taker>=0.60,takerDelta>=0.05,
      closeLocation>=0.55,Number.isFinite(relativeBtc)&&relativeBtc>=-3.5,
      structure>=55,buying>=75
    ].filter(Boolean).length;
    // Preserve a very narrow low-volume watch lane for measured buyer absorption.
    // It cannot pass an actionable/entry gate and cannot override stale data or risk flags.
    const strongBuyerAbsorptionEarly=ds.candle_data_valid===true&&
      ds.volume_gate_pass===false&&ds.data_stale!==true&&ds.stale!==true&&
      ds.future_data_detected!==true&&!ds.last_error&&
      quality>=85&&liquidityQuality>=65&&quoteVolume>=PRE_MOVE_LOW_VOLUME_WATCH_PRIORITY_MIN_QUOTE_VOLUME&&quoteVolume<minQuoteVolume24h&&
      Number.isFinite(dailyChange)&&dailyChange>=-8&&dailyChange<=8&&
      Number.isFinite(sessionReturn)&&sessionReturn>=-3&&sessionReturn<=6&&
      Number.isFinite(oneHourReturn)&&oneHourReturn>=-2&&oneHourReturn<=4.5&&
      score>=58&&volume>=0.50&&trades>=0.75&&
      taker>=0.60&&takerDelta>=0.05&&closeLocation>=0.55&&
      Number.isFinite(relativeBtc)&&relativeBtc>=-3.5&&
      structure>=55&&buying>=75&&strongBuyerChecks>=7;
    // Relative-strength buyer absorption: keep an exceptionally strong coin visible
    // when the broad session is red, instead of requiring the coin itself to be green.
    // The profile is closed-candle, liquid, high-quality and WATCH ONLY.
    const relativeStrengthBuyerChecks=[
      volume>=1.25,trades>=1.15,taker>=0.62,takerDelta>=0.05,
      closeLocation>=0.55,Number.isFinite(relativeMarket)&&relativeMarket>=0.25,
      squeeze>=35,structure>=60,buying>=75
    ].filter(Boolean).length;
    const relativeStrengthBuyerAbsorptionEarly=ds.data_valid===true&&
      ds.candle_data_valid===true&&ds.data_stale!==true&&ds.stale!==true&&
      ds.future_data_detected!==true&&!ds.last_error&&
      quality>=90&&liquidityQuality>=80&&quoteVolume>=minQuoteVolume24h&&
      Number.isFinite(dailyChange)&&dailyChange>=-5&&dailyChange<=5&&
      Number.isFinite(sessionReturn)&&sessionReturn>=-3&&sessionReturn<=3.5&&
      Number.isFinite(oneHourReturn)&&oneHourReturn>=-0.5&&oneHourReturn<=2.5&&
      score>=68&&volume>=1.25&&trades>=1.15&&
      taker>=0.62&&takerDelta>=0.05&&closeLocation>=0.55&&
      Number.isFinite(relativeMarket)&&relativeMarket>=0.25&&
      squeeze>=35&&structure>=60&&buying>=75&&relativeStrengthBuyerChecks>=8;
    const riskFlags=Array.isArray(x?.risk_flags)?x.risk_flags.map(v=>String(v).toUpperCase()):[];
    if(ds.candle_data_valid!==true||ds.data_stale===true||ds.last_error||
       !Number.isFinite(quality)||quality<minDataQuality||
       p.evidence_complete!==true||p.closed_candles_only!==true||
       p.already_moved===true||p.stage==='ALREADY_MOVED'||
       !Number.isFinite(score)||score<minScore||
       !Number.isFinite(sessionReturn)||(!strongBuyerAbsorptionEarly&&!compressedBuyerAbsorptionEarly&&!relativeStrengthBuyerAbsorptionEarly&&sessionReturn< -1.5)||sessionReturn>(relativeStrengthBuyerAbsorptionEarly?3.5:strongBuyerAbsorptionEarly?6:8)||
       !Number.isFinite(oneHourReturn)||(!strongBuyerAbsorptionEarly&&(oneHourReturn< -1.25||oneHourReturn>4.5))||
       !Number.isFinite(dailyChange)||Math.abs(dailyChange)>=20||
       (coreChecks.filter(Boolean).length<2&&!tickerActivityEarly&&!compressedBuyerAbsorptionEarly&&!strongBuyerAbsorptionEarly&&!relativeStrengthBuyerAbsorptionEarly)||
       (structureChecks.filter(Boolean).length<1&&!tickerActivityEarly&&!compressedBuyerAbsorptionEarly&&!strongBuyerAbsorptionEarly&&!relativeStrengthBuyerAbsorptionEarly)||
       riskFlags.some(flag=>hardRisks.has(flag))) continue;

    const blockers=[];
    if(ds.data_valid!==true) {
      if(ds.volume_gate_pass!==true||Number(x?.quote_volume_24h)<minQuoteVolume24h)
        blockers.push('BELOW_MIN_QUOTE_VOLUME');
      if(!Number.isFinite(Number(x?.liquidity_quality))||Number(x.liquidity_quality)<minLiquidityQuality)
        blockers.push('LOW_LIQUIDITY');
      if(!blockers.some(v=>['BELOW_MIN_QUOTE_VOLUME','LOW_LIQUIDITY'].includes(v)))
        blockers.push('LIQUIDITY_UNVERIFIED');
    }
    if(p.flow_transition_confirmed!==true) {
      if(compressedBuyerAbsorptionEarly) {
        blockers.push('COMPRESSED_BUYER_ABSORPTION_MONITOR_ONLY');
      } else if(relativeStrengthBuyerAbsorptionEarly) {
        blockers.push('RELATIVE_STRENGTH_BUYER_ABSORPTION_MONITOR_ONLY');
      } else if(strongBuyerAbsorptionEarly) {
        blockers.push('STRONG_BUYER_ABSORPTION_MONITOR_ONLY');
      } else {
        if(!(volume>=1.12))blockers.push('VOLUME_ACCELERATION_NOT_CONFIRMED');
        if(!(trades>=1.05))blockers.push('TRADE_ACCELERATION_NOT_CONFIRMED');
        if(!(taker>=0.53&&takerDelta>=0.01))blockers.push('BUY_FLOW_NOT_CONFIRMED');
        if(!(closeLocation>=0.54))blockers.push('BUYER_CANDLE_CLOSES_NOT_CONFIRMED');
        blockers.push('BUY_FLOW_NOT_CONFIRMED');
      }
    }
    if(p.price_window_valid!==true)blockers.push('PRICE_WINDOW_NOT_CONFIRMED');
    if(p.structure_gate_passed!==true&&p.structure_confirmed!==true) {
      if(!compressedBuyerAbsorptionEarly&&!relativeStrengthBuyerAbsorptionEarly&&p.flow_led_expansion_confirmed!==true&&!(squeeze>=55))blockers.push('COMPRESSION_NOT_CONFIRMED');
      if(!(structure>=60))blockers.push('STRUCTURE_NOT_CONFIRMED');
      if(!(buying>=60))blockers.push('BUYING_PRESSURE_NOT_CONFIRMED');
    }
    if(!compressedBuyerAbsorptionEarly&&!strongBuyerAbsorptionEarly&&!relativeStrengthBuyerAbsorptionEarly&&(sessionReturn<0||sessionReturn>6))blockers.push('SESSION_MOVE_NOT_CONFIRMED');
    if(score<62)blockers.push('SCORE_BELOW_ACTIONABLE_THRESHOLD');
    if(tickerActivityEarly)blockers.push('TICKER_ACTIVITY_ACCELERATION_MONITOR_ONLY');
    const watchReasons=[...new Set(blockers.length?blockers:['ACTIONABLE_GATE_NOT_MET'])];
    const cleanSymbol=String(x?.symbol||'').trim().toUpperCase();
    if(!cleanSymbol)continue;
    out.push({
      ...x,
      pre_move_context:{
        ...p,
        ticker_activity_monitor_only:tickerActivityEarly,
        ticker_activity_score:tickerActivityEarly?tickerActivityScore:null,
        compressed_buyer_absorption_monitor_only:compressedBuyerAbsorptionEarly,
        compressed_buyer_absorption_checks:compressedBuyerChecks,
        strong_buyer_absorption_monitor_only:strongBuyerAbsorptionEarly,
        strong_buyer_absorption_checks:strongBuyerChecks,
        relative_strength_buyer_absorption_monitor_only:relativeStrengthBuyerAbsorptionEarly,
        relative_strength_buyer_absorption_checks:relativeStrengthBuyerChecks,
        original_stage:p.stage||'NO_SETUP',
        stage:'WATCH_EARLY',
        watch_only:true,
        actionable:false,
        watch_reason_codes:watchReasons
      },
      watch_only:true,
      alert_eligible:false,
      watch_only_reason:watchReasons[0],
      watch_reason_codes:watchReasons
    });
  }
  return out.sort((a,b)=>
    Number(b.pre_move_context?.ticker_activity_monitor_only===true)-Number(a.pre_move_context?.ticker_activity_monitor_only===true)||
    Number(b.pre_move_context?.compressed_buyer_absorption_monitor_only===true)-Number(a.pre_move_context?.compressed_buyer_absorption_monitor_only===true)||
    Number(b.pre_move_context?.strong_buyer_absorption_monitor_only===true)-Number(a.pre_move_context?.strong_buyer_absorption_monitor_only===true)||
    Number(b.ticker_activity?.score||0)-Number(a.ticker_activity?.score||0)||
    Number(b.pre_move_context?.score)-Number(a.pre_move_context?.score)||
    Number(a.pre_move_context?.session_return_pct)-Number(b.pre_move_context?.session_return_pct)||
    String(a.symbol).localeCompare(String(b.symbol))
  );
}

export function buildHistoricalFollowThrough(candles,now=Date.now(),{
  matchThreshold=68,
  maxSamples=8,
  shortBars=6,
  longBars=24
}={}){
  const rows=(Array.isArray(candles)?candles:[]).filter(c=>
    c?.closed!==false&&Number.isFinite(Number(c?.closeTime))&&Number(c.closeTime)<=now&&
    Number(c.open)>0&&Number(c.high)>=Number(c.low)&&Number(c.low)>0&&Number(c.close)>0&&
    Number(c.volume)>=0
  );
  if(rows.length<40)return{
    samples:0,score:50,hit_rate_short:null,hit_rate_long:null,median_mfe_short:null,
    median_mfe_long:null,median_mae_short:null,similarity:null,method:'HISTORICAL_ANALOG_V1'
  };
  const avgRange=(a)=>{
    const xs=a.map(x=>(Number(x.high)-Number(x.low))/Math.max(Number(x.close),1e-12)).filter(Number.isFinite);
    return xs.length?xs.reduce((s,x)=>s+x,0)/xs.length:null;
  };
  const vectorAt=(i)=>{
    if(i<20)return null;
    const close=Number(rows[i].close);
    const prev3=Number(rows[i-3].close);
    const prev12=Number(rows[i-12].close);
    const recent=rows.slice(i-3,i+1);
    const base=rows.slice(i-15,i-3);
    const avg=(a,f)=>{const xs=a.map(f).filter(Number.isFinite);return xs.length?xs.reduce((s,x)=>s+x,0)/xs.length:null;};
    const volR=(avg(recent,x=>Number(x.volume))||0)/(avg(base,x=>Number(x.volume))||1);
    const takerVol=recent.reduce((s,x)=>s+(Number(x.takerBuyBaseVolume)||0),0);
    const totalVol=recent.reduce((s,x)=>s+(Number(x.volume)||0),0);
    const taker=totalVol>0?takerVol/totalVol:null;
    const rr=(avgRange(recent)||0)/(avgRange(base)||1);
    const window20=rows.slice(i-19,i+1);
    const hi=Math.max(...window20.map(x=>Number(x.high)));
    const lo=Math.min(...window20.map(x=>Number(x.low)));
    const pos=hi>lo?(close-lo)/(hi-lo)*100:null;
    let hl=0;
    for(let j=Math.max(1,i-6);j<=i;j++)if(Number(rows[j].low)>Number(rows[j-1].low))hl++;
    return {ret3:Number.isFinite(prev3)&&prev3!==0?(close-prev3)/prev3*100:null,ret12:Number.isFinite(prev12)&&prev12!==0?(close-prev12)/prev12*100:null,volR,taker,rangeR:rr,pos,hl};
  };
  const pctDiff=(a,b,scale)=>Number.isFinite(a)&&Number.isFinite(b)?Math.max(0,Math.min(100,100-Math.abs(a-b)/scale*100)):null;
  const current=vectorAt(rows.length-1);
  if(!current)return{samples:0,score:50,hit_rate_short:null,hit_rate_long:null,median_mfe_short:null,median_mfe_long:null,median_mae_short:null,similarity:null,method:'HISTORICAL_ANALOG_V1'};
  const specs=[['ret3',.20,1.2],['ret12',.12,4],['volR',.20,.9],['taker',.16,.10],['rangeR',.12,.45],['pos',.10,28],['hl',.10,4]];
  const analogs=[];
  const lastUsable=rows.length-1-longBars;
  for(let i=20;i<=lastUsable;i++){
    const v=vectorAt(i);
    if(!v)continue;
    let total=0,weight=0;
    for(const [key,w,scale] of specs){
      const s=pctDiff(Number(current[key]),Number(v[key]),scale);
      if(s==null)continue;
      total+=s*w;weight+=w;
    }
    const similarity=weight>0?total/weight:0;
    if(similarity>=matchThreshold){
      const base=Number(rows[i].close);
      const future=rows.slice(i+1,i+1+longBars);
      const short=future.slice(0,shortBars);
      const mfe=(xs)=>xs.length?Math.max(...xs.map(x=>(Number(x.high)-base)/base*100)):null;
      const mae=(xs)=>xs.length?Math.min(...xs.map(x=>(Number(x.low)-base)/base*100)):null;
      const mfeS=mfe(short),mfeL=mfe(future),maeS=mae(short);
      if(Number.isFinite(mfeS)&&Number.isFinite(mfeL)){
        analogs.push({similarity,mfeS,mfeL,maeS});
      }
    }
  }
  analogs.sort((a,b)=>b.similarity-a.similarity);
  const selected=analogs.slice(0,Math.max(1,Math.min(maxSamples,analogs.length)));
  if(!selected.length)return{
    samples:0,score:50,hit_rate_short:null,hit_rate_long:null,median_mfe_short:null,
    median_mfe_long:null,median_mae_short:null,similarity:null,method:'HISTORICAL_ANALOG_V1'
  };
  const median=(xs)=>{
    const a=xs.map(Number).filter(Number.isFinite).sort((x,y)=>x-y);
    if(!a.length)return null;
    const m=Math.floor(a.length/2);
    return a.length%2?a[m]:(a[m-1]+a[m])/2;
  };
  const hitS=selected.filter(x=>x.mfeS>=2).length/selected.length;
  const hitL=selected.filter(x=>x.mfeL>=5).length/selected.length;
  const medS=median(selected.map(x=>x.mfeS));
  const medL=median(selected.map(x=>x.mfeL));
  const medMae=median(selected.map(x=>x.maeS));
  const sim=median(selected.map(x=>x.similarity));
  const score=clamp(
    50+
    (hitS-.5)*55+
    (hitL-.5)*35+
    Math.max(-12,Math.min(12,(Number(medS)||0)-1))*1.5+
    Math.max(-10,Math.min(10,(Number(medL)||0)-2))*.8-
    Math.max(0,Math.abs(Number(medMae)||0)-1)*5+
    ((Number(sim)||50)-68)*.12
  );
  return{
    samples:selected.length,
    score:Number(score.toFixed(1)),
    hit_rate_short:Number((hitS*100).toFixed(1)),
    hit_rate_long:Number((hitL*100).toFixed(1)),
    median_mfe_short:Number(Number(medS).toFixed(2)),
    median_mfe_long:Number(Number(medL).toFixed(2)),
    median_mae_short:Number(Number(medMae).toFixed(2)),
    similarity:Number(Number(sim).toFixed(1)),
    method:'HISTORICAL_ANALOG_V1',
    target_short:'+2% within 30m',
    target_long:'+5% within 2h'
  };
}


export function buildFastImpulseContext(candles,ticker,now){
  const closed=(Array.isArray(candles)?candles:[])
    .filter(c=>c?.closed!==false&&Number.isFinite(Number(c?.closeTime))&&Number(c.closeTime)<=now&&
      Number.isFinite(Number(c?.open))&&Number.isFinite(Number(c?.high))&&
      Number.isFinite(Number(c?.low))&&Number.isFinite(Number(c?.close))&&
      Number.isFinite(Number(c?.volume)));
  if(closed.length<30)return{available:false,closed_candles_only:true,candle_count:closed.length,score:null,stage:'INSUFFICIENT'};
  const closes=closed.map(c=>Number(c.close));
  const recent=closed.slice(-3),prev3=closed.slice(-6,-3),base=closed.slice(-27,-6);
  const avg=(rows,field)=>{const xs=rows.map(x=>Number(x?.[field])).filter(Number.isFinite);return xs.length?xs.reduce((a,b)=>a+b,0)/xs.length:null};
  const sum=(rows,field)=>rows.reduce((s,x)=>{const v=Number(x?.[field]);return s+(Number.isFinite(v)&&v>0?v:0)},0);
  const avgRange=rows=>{const xs=rows.map(x=>Number(x.high)-Number(x.low)).filter(Number.isFinite);return xs.length?xs.reduce((a,b)=>a+b,0)/xs.length:null};
  const avgBodyStrength=rows=>{const xs=rows.map(x=>{const h=Number(x.high),l=Number(x.low),o=Number(x.open),cl=Number(x.close),r=h-l;return r>0?Math.max(0,(cl-o)/r):0}).filter(Number.isFinite);return xs.length?xs.reduce((a,b)=>a+b,0)/xs.length:null};
  const last=closed.at(-1),previous=closed.at(-2),currentClose=Number(last.close),lastRange=Math.max(Number(last.high)-Number(last.low),1e-12);
  const closeLocation=clamp((currentClose-Number(last.low))/lastRange*100);
  const recentVol=avg(recent,'volume'),baseVol=avg(base,'volume');
  const volumeRatio=Number.isFinite(recentVol)&&Number.isFinite(baseVol)&&baseVol>0?recentVol/baseVol:null;
  const recentBuyVol=sum(recent,'takerBuyBaseVolume'),recentVolSum=sum(recent,'volume');
  const prevBuyVol=sum(prev3,'takerBuyBaseVolume'),prevVolSum=sum(prev3,'volume');
  const buyRatio=recentVolSum>0?recentBuyVol/recentVolSum:null;
  const prevBuyRatio=prevVolSum>0?prevBuyVol/prevVolSum:null;
  const buyDelta=Number.isFinite(buyRatio)&&Number.isFinite(prevBuyRatio)?buyRatio-prevBuyRatio:null;
  const roc15=closes.length>=4&&closes.at(-4)>0?(currentClose-closes.at(-4))/closes.at(-4)*100:null;
  const roc30=closes.length>=7&&closes.at(-7)>0?(currentClose-closes.at(-7))/closes.at(-7)*100:null;
  const roc60=closes.length>=13&&closes.at(-13)>0?(currentClose-closes.at(-13))/closes.at(-13)*100:null;
  const acceleration=Number.isFinite(roc15)&&Number.isFinite(roc30)?roc15-(roc30/2):null;
  const ema9=ema(closes,9),ema21=ema(closes,21);
  const emaAlignment=Number.isFinite(ema9)&&Number.isFinite(ema21)?currentClose>ema9&&ema9>=ema21?92:currentClose>ema9?72:currentClose>ema21?55:30:null;
  const prior20=closed.slice(-21,-1);
  const priorHigh=Math.max(...prior20.map(x=>Number(x.high)).filter(Number.isFinite));
  const breakout=Number.isFinite(priorHigh)&&currentClose>=priorHigh;
  const breakoutDistance=Number.isFinite(priorHigh)&&priorHigh>0?(currentClose-priorHigh)/priorHigh*100:null;
  const breakoutScore=breakout?95:Number.isFinite(breakoutDistance)&&breakoutDistance>=-0.5?82:Number.isFinite(breakoutDistance)&&breakoutDistance>=-1.5?68:42;
  const recentRange=avgRange(recent),baseRange=avgRange(base);
  const rangeRatio=Number.isFinite(recentRange)&&Number.isFinite(baseRange)&&baseRange>0?recentRange/baseRange:null;
  const rangeExpansionScore=Number.isFinite(rangeRatio)?clamp(50+(rangeRatio-1)*85):50;
  const volumeScore=Number.isFinite(volumeRatio)?clamp(50+(volumeRatio-1)*80):45;
  const buyScore=Number.isFinite(buyRatio)?clamp(50+(buyRatio-.5)*300+(Number.isFinite(buyDelta)?buyDelta*240:0)):45;
  const momentumScore=clamp(
    (Number.isFinite(roc15)?clamp(50+roc15*20):45)*0.45+
    (Number.isFinite(roc30)?clamp(50+roc30*12):45)*0.25+
    (Number.isFinite(acceleration)?clamp(50+acceleration*35):45)*0.30
  );
  const bodyStrength=avgBodyStrength(recent);
  const bodyScore=Number.isFinite(bodyStrength)?clamp(50+bodyStrength*90):45;
  const fastScore=clamp(momentumScore*0.24+volumeScore*0.20+buyScore*0.16+breakoutScore*0.14+emaAlignment*0.10+rangeExpansionScore*0.07+bodyScore*0.05+closeLocation*0.04);
  const leaders=[
    volumeScore>=62?'FAST_VOLUME_AWAKENING':null,
    momentumScore>=62?'FAST_MOMENTUM_AWAKENING':null,
    buyScore>=62?'FAST_TAKER_BUY_PRESSURE':null,
    breakoutScore>=68?'FAST_BREAKOUT_PRESSURE':null,
    emaAlignment>=68?'FAST_EMA_ALIGNMENT':null,
    rangeExpansionScore>=60?'FAST_RANGE_EXPANSION':null,
    bodyScore>=62?'FAST_BULLISH_BODY':null,
    closeLocation>=70?'FAST_CLOSE_NEAR_HIGH':null,
    Number.isFinite(buyDelta)&&buyDelta>=0.015?'FAST_TAKER_ACCELERATION':null,
    Number.isFinite(acceleration)&&acceleration>0.15?'FAST_PRICE_ACCELERATION':null
  ].filter(Boolean);
  const stage=fastScore>=78?'IMPULSE_START':fastScore>=68?'EARLY_IMPULSE':fastScore>=60?'WATCH':'NEUTRAL';
  return {
    available:true,closed_candles_only:true,interval:'5m',candle_count:closed.length,
    last_closed_time:Number(last.closeTime),previous_closed_time:Number(previous?.closeTime)||null,
    current_close:currentClose,roc_15m:roc15,roc_30m:roc30,roc_60m:roc60,
    acceleration_pct:Number.isFinite(acceleration)?acceleration:null,
    volume_ratio:Number.isFinite(volumeRatio)?volumeRatio:null,
    taker_buy_ratio:Number.isFinite(buyRatio)?buyRatio:null,
    taker_buy_delta:Number.isFinite(buyDelta)?buyDelta:null,
    ema9:Number.isFinite(ema9)?ema9:null,ema21:Number.isFinite(ema21)?ema21:null,
    breakout_of_20:breakout,breakout_distance_pct:Number.isFinite(breakoutDistance)?breakoutDistance:null,
    close_location_pct:closeLocation,range_ratio:Number.isFinite(rangeRatio)?rangeRatio:null,
    scores:{
      momentum:Number.isFinite(momentumScore)?Math.round(momentumScore*10)/10:null,
      volume:Number.isFinite(volumeScore)?Math.round(volumeScore*10)/10:null,
      taker_buy:Number.isFinite(buyScore)?Math.round(buyScore*10)/10:null,
      breakout:Number.isFinite(breakoutScore)?Math.round(breakoutScore*10)/10:null,
      ema:Number.isFinite(emaAlignment)?Math.round(emaAlignment*10)/10:null,
      range_expansion:Number.isFinite(rangeExpansionScore)?Math.round(rangeExpansionScore*10)/10:null,
      body:Number.isFinite(bodyScore)?Math.round(bodyScore*10)/10:null
    },
    score:Math.round(fastScore*10)/10,stage,leaders
  };
}

export function buildCandidateContract({
  ticker,
  deep,
  rank,
  now,
  minDataQuality = MARKET_RADAR_DEFAULTS.minDataQuality,
  minLiquidityQuality = MARKET_RADAR_DEFAULTS.minLiquidityQuality,
  maxTriggerAgeMs = MARKET_RADAR_DEFAULTS.maxTriggerAgeMs,
  includeAnalysisPayload = false
}) {
  const symbol = ticker.symbol;
  const series = deep.series || {};
  const fastImpulseContext = buildFastImpulseContext(deep.fast?.candles || [], ticker, deep.completedAt);
  const v4 = validateSeries(series['4h'] || [], '4h');
  const v1 = validateSeries(series['1h'] || [], '1h');
  const v15 = validateSeries(series['15m'] || [], '15m');
  const allCandles = [...(series['4h'] || []), ...(series['1h'] || []), ...(series['15m'] || [])];
  const last15 = latestClosed(series['15m'] || []);
  const triggerAgeMs = freshnessMs(series['15m'] || [], deep.completedAt);
  const future = futureData(allCandles, deep.completedAt);
  const integrityIssues = v4.issues.length + v1.issues.length + v15.issues.length;
  const seriesComplete = Boolean(last15) && v4.valid && v1.valid && v15.valid;
  const stale = !Number.isFinite(triggerAgeMs) || triggerAgeMs > maxTriggerAgeMs;

  let dataQuality = 0;
  if (seriesComplete && !future && !stale) {
    dataQuality = Math.max(0, Math.min(100, 100 - Math.min(30, integrityIssues * 5)));
  }

  const liquidity = deep.liquidity || {
    quality: 0,
    allowed: false,
    reasons: ['LIQUIDITY_DATA_UNAVAILABLE'],
    spreadBps: null
  };
  const strategies = Array.isArray(deep.evaluation) ? deep.evaluation : [];
  const best = chooseStrategy(strategies);
  const acceptedStrategies=strategies.filter(function(s){return s.accepted;}).map(function(s){return s.id;});
  const rejectedStrategies=strategies.filter(function(s){return s.signal_state==='REJECTED';});
  const insufficientStrategies=strategies.filter(function(s){return s.signal_state==='INSUFFICIENT_DATA';});

  const hardGateReasons = [];
  if (!seriesComplete) hardGateReasons.push('INSUFFICIENT_CLOSED_DATA');
  if (future) hardGateReasons.push('FUTURE_DATA');
  if (stale) hardGateReasons.push('STALE_DATA');
  if (!v4.valid || !v1.valid || !v15.valid) hardGateReasons.push('CANDLE_INTEGRITY_FAILURE');
  if (!liquidity.allowed) hardGateReasons.push('LIQUIDITY_GATE_FAILED');
  if (liquidity.quality < minLiquidityQuality) hardGateReasons.push('LOW_LIQUIDITY');
  if (!deep.success) hardGateReasons.push('DEEP_SCAN_FAILED');

  const gatePass = deep.success &&
    seriesComplete &&
    !future &&
    !stale &&
    liquidity.allowed === true &&
    liquidity.quality >= minLiquidityQuality &&
    dataQuality >= minDataQuality;

  const overallScore = gatePass && best && Number.isFinite(Number(best.score?.value)) ? Math.round(Number(best.score.value) * 100) / 100 : null;
  const signalState = !gatePass
    ? 'INSUFFICIENT_DATA'
    : best?.state === 'CONFIRMED'
      ? 'CONFIRMED'
      : best?.state === 'CANDIDATE'
        ? 'CANDIDATE'
        : 'NO_SIGNAL';

  const reasonCodes = [
    ...hardGateReasons,
    ...(best?.reason_codes || []),
    ...(liquidity.reasons || [])
  ];
  const invalidation = [...new Set([
    ...(best?.invalidation || []),
    stale ? 'DATA_STALE' : null,
    future ? 'FUTURE_DATA_DETECTED' : null,
    !v4.valid || !v1.valid || !v15.valid ? 'CANDLE_GAP_OR_INTEGRITY_ERROR' : null,
    liquidity.quality < minLiquidityQuality ? 'LIQUIDITY_BELOW_' + minLiquidityQuality : null
  ].filter(Boolean))];
  const riskFlags = [
    ...(liquidity.reasons || []),
    stale ? 'STALE_DATA' : null,
    future ? 'FUTURE_DATA' : null,
    !v4.valid || !v1.valid || !v15.valid ? 'CANDLE_INTEGRITY_FAILURE' : null,
    ...(deep.evaluation?.signal?.risk_reasons || [])
  ].filter(Boolean);

  const bottomContext=buildBottomMarketContext(series, ticker, deep.completedAt, {book: deep.depth, liquidity});
  const preMoveContext=buildPreMoveContext(series, ticker, deep.completedAt, bottomContext);

  const evidence = [
    { type: 'market', code: 'QUOTE_VOLUME_24H', value: ticker.quoteVolume24h },
    { type: 'market', code: 'TRADE_COUNT_24H', value: ticker.tradeCount24h },
    { type: 'market', code: 'PRICE_CHANGE_24H', value: ticker.priceChange24h },
    { type: 'quality', code: 'DATA_QUALITY', value: dataQuality },
    { type: 'quality', code: 'LIQUIDITY_QUALITY', value: liquidity.quality },
    ...strategies.flatMap(s => Object.entries(s.evidence).map(([code, value]) => ({
      type: 'strategy',
      strategy: s.id,
      code,
      value
    })))
  ];

  const activeStrategyCount=listActiveStrategies().length;
  const coverage={required_timeframes:['4h','1h','15m'],available_timeframes:['4h','1h','15m'].filter(function(tf){return Array.isArray(series[tf])&&series[tf].length>0;}),strategy_count:activeStrategyCount,evaluated_strategy_count:strategies.length,ratio:activeStrategyCount?strategies.length/activeStrategyCount:0};

  const lastError = deep.error ? String(deep.error?.message || deep.error) : null;
  const source = combineSource([
    deep.sources?.exchangeInfo,
    deep.sources?.ticker,
    ...(deep.sources?.klines || []),
    deep.sources?.fastKlines,
    deep.sources?.depth
  ]);

  return {
    symbol,
    rank,
    // Ticker price is factual market data and remains visible even when the deep gate fails.
    // The candidate remains fail-closed through data_status.data_valid.
    last_price: Number.isFinite(Number(ticker?.lastPrice)) ? Number(ticker.lastPrice) : null,
    price_change_24h: ticker.priceChange24h,
    high_price_24h: ticker.highPrice24h,
    low_price_24h: ticker.lowPrice24h,
    quote_volume_24h: ticker.quoteVolume24h,
    bottom_context: bottomContext,
    pre_move_context: preMoveContext,
    liquidity_quality: Math.round(Number(liquidity.quality) * 100) / 100,
    data_quality: dataQuality,
    confidence_score: 'UNKNOWN',
    market_regime: 'UNKNOWN',
    overall_score: gatePass && best && Number.isFinite(Number(best.score?.value)) ? Math.round(Number(best.score.value) * 100) / 100 : null,
    coverage,
    decision_band: gatePass ? decisionBand(overallScore) : 'insufficient',
    signal_state: signalState,
    direction: best?.direction || 'NONE',
    best_strategy: best?.id || null,
    strategies,
    accepted_strategies: acceptedStrategies,
    rejected_strategies: rejectedStrategies,
    insufficient_strategies: insufficientStrategies,
    evidence,
    reason_codes: [...new Set(reasonCodes)],
    invalidation,
    risk_flags: [...new Set(riskFlags)],
    fast_impulse_context: fastImpulseContext,
    data_status: {
      data_stale: stale,
      data_valid: gatePass,
      last_error: lastError,
      source,
      fetch_age_ms: Number.isFinite(deep.minFetchAgeMs) ? Math.max(0, Math.trunc(deep.minFetchAgeMs)) : null
    },
    paper_trading: true,
    real_order_execution: false,
    ...(includeAnalysisPayload ? {_analysis: Object.freeze({series, depth: deep.depth, fast: deep.fast, liquidity, evaluation: strategies, completedAt: deep.completedAt})} : {})
  };
}

export async function boundedMap(items, concurrency, worker) {
  const list = [...items];
  const out = Array(list.length);
  let cursor = 0;
  const width = Math.max(1, Math.min(Number(concurrency) || 1, list.length || 1));
  async function runner() {
    while (true) {
      const index = cursor++;
      if (index >= list.length) return;
      out[index] = await worker(list[index], index);
    }
  }
  await Promise.all(Array.from({ length: width }, () => runner()));
  return out;
}

function shouldRetry(error) {
  const m = String(error?.message || error || '');
  // A single bounded retry handles transient Binance HTTP 451 responses.
  return /TIMEOUT|429|418|451|502|503|504|NETWORK|FETCH|UNAVAILABLE|ECONN|ENOTFOUND|ETIMEDOUT/.test(m);
}

export async function withRetry(task, {
  attempts = MARKET_RADAR_DEFAULTS.retryAttempts,
  baseMs = MARKET_RADAR_DEFAULTS.retryBaseMs,
  maxBackoffMs = MARKET_RADAR_DEFAULTS.maxBackoffMs,
  sleepFn = sleepDefault
} = {}) {
  let lastError;
  for (let attempt = 0; attempt <= attempts; attempt++) {
    try {
      return await task(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= attempts || !shouldRetry(error)) break;
      const waitMs = Math.min(maxBackoffMs, baseMs * (2 ** attempt));
      await sleepFn(waitMs);
    }
  }
  throw lastError || new Error('MARKET_RADAR_REQUEST_FAILED');
}

export class MarketUniverseScanner {
  constructor({
    rest,
    strategyConfig,
    config = {},
    clock = () => Date.now(),
    sleepFn = sleepDefault,
    strategyEvaluator = null,
    rotationStateStore = null
  } = {}) {
    if (!rest || typeof rest.request !== 'function') throw new Error('REST_CLIENT_REQUIRED');
    this.rest = rest;
    this.config = { ...MARKET_RADAR_DEFAULTS, ...config };
    this.strategyConfig = strategyConfig;
    this.clock = clock;
    this.sleepFn = sleepFn;
    this.strategyEvaluator = strategyEvaluator;
    // The Pre-Move rotation cursor is kept in DurableStore so process restarts
    // continue coverage rather than returning to the same alphabetic slice.
    this.rotationStateStore = rotationStateStore;
    this._requests = new Map();
    this._scanFlights = new Map();
    // Serialize Pre-Move scans across limits: the same REST client/request map is shared,
    // so different concurrent limits must not reset its in-flight request cache mid-scan.
    this._preMoveScanTails = new Map();
    this._preMoveRotationCycle = 0;
    this._preMoveRotationOffset = 0;
    this._preMoveLowVolumeWatchRotationOffset = 0;
  }

  // RestClient already tries every configured Binance mirror within one request.
  // Allow at most ONE second sweep for the small discovery endpoints only. Deep
  // candle/depth requests retain their single multi-host pass to avoid load bursts.
  restRetryAttempts(path) {
    const multiHost = Array.isArray(this.rest?.baseUrls) && this.rest.baseUrls.length > 1;
    const configured = Math.max(0,Math.trunc(Number(this.config.retryAttempts)||0));
    if (!multiHost) return configured;
    const discoveryPath = path === '/api/v3/exchangeInfo' || path === '/api/v3/ticker/24hr';
    return discoveryPath ? Math.min(1,configured) : 0;
  }

  async requestOnce(path, query = {}) {
    const key = path + '?' + new URLSearchParams(query).toString();
    if (this._requests.has(key)) return this._requests.get(key);
    const promise = withRetry(
      () => this.rest.request(path, query),
      {
        attempts: this.restRetryAttempts(path),
        baseMs: this.config.retryBaseMs,
        maxBackoffMs: this.config.maxBackoffMs,
        sleepFn: this.sleepFn
      }
    );
    this._requests.set(key, promise);
    try {
      return await promise;
    } catch (error) {
      this._requests.delete(key);
      throw error;
    }
  }

  async exchangeInfo() {
    const r = await this.requestOnce('/api/v3/exchangeInfo');
    return { data: r.data, source: r.source, receivedAt: this.clock() };
  }

  async ticker24h() {
    // MINI preserves open/high/low/last prices, base/quote volume, timestamps,
    // and trade count while omitting large ancillary FULL fields. Compute the
    // standard rolling 24h percent from the same open/last prices when MINI
    // does not supply priceChangePercent.
    const r = await this.requestOnce('/api/v3/ticker/24hr',{type:'MINI'});
    const data=Array.isArray(r.data)?r.data.map(row=>{
      const explicit=Number(row?.priceChangePercent);
      const open=Number(row?.openPrice);
      const last=Number(row?.lastPrice);
      const priceChangePercent=Number.isFinite(explicit)
        ?explicit
        :open>0&&last>0?Math.round((last/open-1)*100*1e8)/1e8:null;
      return {...row,priceChangePercent};
    }):r.data;
    return { data, source: r.source, receivedAt: this.clock() };
  }

  async fetchSeries(symbol, interval, limit = this.config.deepKlines) {
    const safeLimit = Math.max(50, Math.trunc(Number(limit) || this.config.deepKlines));
    return withRetry(
      () => this.rest.klines(symbol, interval, { limit: safeLimit }),
      {
        attempts: this.restRetryAttempts(),
        baseMs: this.config.retryBaseMs,
        maxBackoffMs: this.config.maxBackoffMs,
        sleepFn: this.sleepFn
      }
    );
  }

  async fetchDepth(symbol, limit = 100) {
    const safeLimit = Math.max(5, Math.min(100, Math.trunc(Number(limit) || 100)));
    return withRetry(
      () => this.rest.depth(symbol, safeLimit),
      {
        attempts: this.restRetryAttempts(),
        baseMs: this.config.retryBaseMs,
        maxBackoffMs: this.config.maxBackoffMs,
        sleepFn: this.sleepFn
      }
    );
  }

  computeLiquidity(book, ticker) {
    if (!book?.bids?.length || !book?.asks?.length) {
      return { quality: 0, allowed: false, reasons: ['LIQUIDITY_DATA_UNAVAILABLE'], spreadBps: null };
    }
    const bid = Number(book.bids[0][0]);
    const ask = Number(book.asks[0][0]);
    if (!(bid > 0) || !(ask >= bid)) {
      return { quality: 0, allowed: false, reasons: ['INVALID_BOOK'], spreadBps: null };
    }
    const mid = (bid + ask) / 2;
    const depthBand = this.config.depthBandPct ?? 0.005;
    let bidDepth = 0;
    let askDepth = 0;
    for (const [p, q] of book.bids) {
      if (Number(p) >= mid * (1 - depthBand) && Number(q) >= 0) bidDepth += Number(p) * Number(q);
    }
    for (const [p, q] of book.asks) {
      if (Number(p) <= mid * (1 + depthBand) && Number(q) >= 0) askDepth += Number(p) * Number(q);
    }
    const totalDepth = bidDepth + askDepth;
    const spreadBps = (ask - bid) / mid * 10000;
    const quality = scoreLiquidity({
      spread: spreadBps,
      totalDepth,
      quoteVolume24h: ticker.quoteVolume24h,
      tradeCount24h: ticker.tradeCount24h,
      maxSpreadBps: this.config.maxSpreadBps ?? 20,
      minTrades24h: this.config.minTrades24h ?? 100,
      minQuoteVolume24h: this.config.minQuoteVolume24h ?? null
    });
    const reasons = [];
    if (spreadBps > (this.config.maxSpreadBps ?? 20)) reasons.push('WIDE_SPREAD');
    if (quality < (this.config.minLiquidityQuality ?? 60)) reasons.push('LOW_LIQUIDITY');
    return {
      quality,
      allowed: reasons.length === 0,
      reasons,
      spreadBps,
      bid,
      ask,
      totalDepth,
      bidDepth,
      askDepth
    };
  }

  async scanSymbol(ticker, rank, sources = {}, options = {}) {
    const klinesLimit = Math.max(50, Math.trunc(Number(options.klinesLimit) || this.config.deepKlines));
    const startedAt = this.clock();
    const series = {};
    const klinesSources = [];
    let depthRaw = null;
    let depthSource = null;
    let fastDeep = {interval:null,candles:[],source:null};
    let error = null;

    try {
      const fastInterval=String(options.fastInterval||'').trim();
      const fastLimit=Math.max(40,Math.trunc(Number(options.fastKlines)||96));
      // Core candle timeframes are mandatory; depth/fast candles are optional enrichments.
      // A single 451/429/timeout from an optional endpoint must not collapse the whole 20-analyst run.
      const tfSettled = await Promise.allSettled(
        ['4h','1h','15m'].map(async tf => {
          const r = await this.fetchSeries(ticker.symbol, tf, klinesLimit);
          const fetchedAt = Number(r.receivedAt) || this.clock();
          return {
            tf,
            source: r.source ?? null,
            candles: Array.isArray(r.candles)
              ? r.candles.map(c => ({ ...c, symbol: ticker.symbol, timeframe: tf }))
              : normalizeRawKlines(r.data, r.source, fetchedAt)
          };
        })
      );
      for (let i=0;i<tfSettled.length;i++) {
        const item=tfSettled[i];
        const tf=['4h','1h','15m'][i];
        if(item.status==='fulfilled') {
          series[tf]=item.value.candles;
          if(item.value.source) klinesSources.push(item.value.source);
        } else {
          error = error || item.reason || new Error('KLINES_FETCH_FAILED:'+tf);
        }
      }

      const depthSettled=await Promise.allSettled([this.fetchDepth(ticker.symbol)]);
      if(depthSettled[0]?.status==='fulfilled') {
        const depth=depthSettled[0].value;
        depthRaw = depth?.data ?? depth;
        depthSource = depth?.source ?? null;
      }

      if(fastInterval) {
        const fastSettled=await Promise.allSettled([this.fetchSeries(ticker.symbol,fastInterval,fastLimit)]);
        if(fastSettled[0]?.status==='fulfilled') {
          const fastResult=fastSettled[0].value;
          const fastCandles=Array.isArray(fastResult?.candles)
            ? fastResult.candles.map(c=>({...c,symbol:ticker.symbol,timeframe:fastInterval}))
            : normalizeRawKlines(fastResult?.data,fastResult?.source,Number(fastResult?.receivedAt)||this.clock());
          fastDeep={interval:fastInterval,candles:fastCandles,source:fastResult?.source??null};
        }
      }
    } catch (e) {
      error = e;
    }

    const completedAt=this.clock();
    const coreSeriesReady=['4h','1h','15m'].every(function(tf){return Array.isArray(series[tf])&&series[tf].length>0;});

    let liquidity;
    try{
      liquidity=this.computeLiquidity(depthRaw,ticker);
    }catch(liquidityError){
      const msg='LIQUIDITY_COMPUTATION_FAILED:'+String(liquidityError?.message||liquidityError);
      error=error||new Error(msg);
      liquidity={quality:0,allowed:false,reasons:['LIQUIDITY_DATA_UNAVAILABLE','LIQUIDITY_COMPUTATION_FAILED'],spreadBps:null};
      console.warn?.('RADARX_SYMBOL_SCAN_FAIL_CLOSED',JSON.stringify({symbol:String(ticker?.symbol||'').toUpperCase(),rank,error:msg}));
    }

    let validSeries={'4h':false,'1h':false,'15m':false};
    let future=false;
    let staleTimeframes=['4h','1h','15m'];
    let evaluation=[];
    try{
      validSeries={
        '4h':Array.isArray(series['4h'])&&validateSeries(series['4h'],'4h').valid,
        '1h':Array.isArray(series['1h'])&&validateSeries(series['1h'],'1h').valid,
        '15m':Array.isArray(series['15m'])&&validateSeries(series['15m'],'15m').valid
      };
      future=futureData(['4h','1h','15m'].flatMap(function(tf){return Array.isArray(series[tf])?series[tf]:[];}),completedAt);
      staleTimeframes=['4h','1h','15m'].filter(function(tf){
        const last=latestClosed(series[tf]||[]);
        return !last||completedAt-Number(last.closeTime)>TIMEFRAME_MS[tf]*2;
      });
      try{
        evaluation=evaluateRegisteredStrategies({
          strategies:listActiveStrategies(),series,depth:depthRaw,ticker,liquidity,future,staleTimeframes,
          validSeries,now:completedAt,config:this.strategyConfig,overrideEvaluator:this.strategyEvaluator
        });
      }catch(strategyError){
        error=error||new Error('STRATEGY_PIPELINE_FAILED:'+String(strategyError?.message||strategyError));
        evaluation=[];
      }
    }catch(analysisError){
      error=error||new Error('MARKET_ANALYSIS_DATA_FAILED:'+String(analysisError?.message||analysisError));
      evaluation=[];
    }

    const deepSuccess=!error&&coreSeriesReady;
    const fetchAges = ['4h', '1h', '15m']
      .map(tf => series[tf])
      .filter(Array.isArray)
      .map(c => Number(c?.at?.(-1)?.sourceTime));

    emitTimeDiagnostics({symbol:ticker.symbol,series,ticker,completedAt,sources:[...klinesSources,depthSource]});

    try{
      return buildCandidateContract({
        ticker,
        deep: {
          success: deepSuccess,
          series,
          fast: fastDeep,
          evaluation,
          liquidity,
          depth: depthRaw,
          sources: {
            exchangeInfo: sources.exchangeInfo,
            ticker: sources.ticker,
            klines: klinesSources,
            fastKlines: fastDeep.source,
            depth: depthSource
          },
          completedAt,
          minFetchAgeMs: fetchAges.filter(Number.isFinite).length
            ? Math.min(...fetchAges.filter(Number.isFinite).map(ts => Math.max(0, completedAt - ts)))
            : Math.max(0, completedAt - startedAt),
          error
        },
        rank,
        now: completedAt,
        minDataQuality: this.config.minDataQuality,
        minLiquidityQuality: this.config.minLiquidityQuality,
        maxTriggerAgeMs: this.config.maxTriggerAgeMs,
        includeAnalysisPayload: Boolean(options.includeAnalysisPayload)
      });
    }catch(candidateError){
      const msg='CANDIDATE_BUILD_FAILED:'+String(candidateError?.message||candidateError);
      console.warn?.('RADARX_SYMBOL_SCAN_FAIL_CLOSED',JSON.stringify({symbol:String(ticker?.symbol||'').toUpperCase(),rank,error:msg,has4h:Array.isArray(series['4h']),has1h:Array.isArray(series['1h']),has15m:Array.isArray(series['15m']),depth:Boolean(depthRaw)}));
      const last15=latestClosed(series['15m']||[]);
      const stale=!Number.isFinite(Number(last15?.closeTime))||completedAt-Number(last15.closeTime)>this.config.maxTriggerAgeMs;
      const safeSeries={};
      for(const tf of ['4h','1h','15m']) safeSeries[tf]=Array.isArray(series[tf])?series[tf]:[];
      const normalizedStrategies=Array.isArray(evaluation)?evaluation:[];
      const reasonCodes=[...new Set([
        'CANDIDATE_BUILD_FAILED',
        'DEEP_SCAN_FAILED',
        ...(stale?['STALE_DATA']:[]),
        ...(future?['FUTURE_DATA']:[]),
        ...(!validSeries['4h']||!validSeries['1h']||!validSeries['15m']?['CANDLE_INTEGRITY_FAILURE']:[]),
        ...(liquidity?.reasons||[])
      ])];
      const source=combineSource([
        sources.exchangeInfo,sources.ticker,...klinesSources,fastDeep.source,depthSource
      ]);
      return {
        symbol:String(ticker?.symbol||'').toUpperCase(),
        rank,
        last_price:Number.isFinite(Number(ticker?.lastPrice))?Number(ticker.lastPrice):null,
        price_change_24h:Number(ticker?.priceChange24h),
        high_price_24h:Number.isFinite(Number(ticker?.highPrice24h))?Number(ticker.highPrice24h):null,
        low_price_24h:Number.isFinite(Number(ticker?.lowPrice24h))?Number(ticker.lowPrice24h):null,
        quote_volume_24h:Number(ticker?.quoteVolume24h)||0,
        bottom_context:{available:false,closed_candles_only:true},
        pre_move_context:{available:false,closed_candles_only:true},
        liquidity_quality:Number(liquidity?.quality)||0,
        data_quality:0,
        confidence_score:'UNKNOWN',
        market_regime:'UNKNOWN',
        overall_score:null,
        coverage:{
          required_timeframes:['4h','1h','15m'],
          available_timeframes:['4h','1h','15m'].filter(tf=>safeSeries[tf].length>0),
          strategy_count:listActiveStrategies().length,
          evaluated_strategy_count:normalizedStrategies.length,
          ratio:listActiveStrategies().length?normalizedStrategies.length/listActiveStrategies().length:0
        },
        decision_band:'insufficient',
        signal_state:'INSUFFICIENT_DATA',
        direction:'NONE',
        best_strategy:null,
        strategies:normalizedStrategies,
        accepted_strategies:[],
        rejected_strategies:normalizedStrategies.filter(s=>s?.signal_state==='REJECTED'),
        insufficient_strategies:normalizedStrategies.filter(s=>s?.signal_state==='INSUFFICIENT_DATA'),
        evidence:[
          {type:'market',code:'QUOTE_VOLUME_24H',value:Number(ticker?.quoteVolume24h)||0},
          {type:'market',code:'PRICE_CHANGE_24H',value:Number(ticker?.priceChange24h)},
          {type:'error',code:'CANDIDATE_BUILD_FAILED',value:msg}
        ],
        reason_codes:reasonCodes,
        invalidation:['CANDIDATE_BUILD_FAILED'],
        risk_flags:['CANDIDATE_BUILD_FAILED'],
        fast_impulse_context:{
          available:false,closed_candles_only:true,interval:fastDeep.interval||null,
          candle_count:Array.isArray(fastDeep.candles)?fastDeep.candles.length:0
        },
        data_status:{
          data_stale:stale,
          data_valid:false,
          last_error:msg,
          source,
          fetch_age_ms:fetchAges.filter(Number.isFinite).length
            ? Math.min(...fetchAges.filter(Number.isFinite).map(ts=>Math.max(0,completedAt-ts)))
            : Math.max(0,completedAt-startedAt)
        },
        paper_trading:true,
        real_order_execution:false,
        ...(options.includeAnalysisPayload?{_analysis:Object.freeze({
          series:safeSeries,depth:depthRaw,fast:fastDeep,liquidity, evaluation:normalizedStrategies,completedAt
        })}:{})
      };
    }
  }

  async scanBottom({ quote = this.config.quote, limit = this.config.scanLimit } = {}) {
    const startedAt = this.clock();
    const normalizedQuote = String(quote || this.config.quote).trim().toUpperCase();
    if (!/^[A-Z]{2,10}$/.test(normalizedQuote)) throw new Error('INVALID_QUOTE');

    this._requests = new Map();

    const info = await this.exchangeInfo(normalizedQuote);
    const universe = buildSpotUniverse(info.data, normalizedQuote);
    const tickerResponse = await this.ticker24h();
    const requested = normalizeRadarLimit(limit, {...this.config, maxScanLimit:50});
    const discoveryLimit = Math.min(
      Math.max(10, requested),
      Math.max(10, Math.min(50, Number(this.config.bottomDiscoveryPool) || 50))
    );
    const discovery = rankBottomTickerRows(tickerResponse.data, universe, {
      minQuoteVolume24h: this.config.minQuoteVolume24h,
      limit: discoveryLimit
    });

    const deepConcurrency = Math.max(
      1,
      Math.min(12, Math.trunc(Number(this.config.bottomDeepConcurrency) || Math.max(this.config.deepConcurrency || 4, 8)))
    );
    const deepKlines = Math.max(
      160,
      Math.min(220, Math.trunc(Number(this.config.bottomDeepKlines) || 220))
    );

    const scanned = await boundedMap(
      discovery,
      deepConcurrency,
      (ticker, i) => this.scanSymbol(
        ticker,
        i + 1,
        {exchangeInfo: info.source, ticker: tickerResponse.source},
        {klinesLimit: deepKlines}
      )
    );

    const valid = scanned
      .filter(Boolean)
      .filter(x => x.data_status?.data_valid === true && Number.isFinite(Number(x.last_price)))
      .sort((a, b) => {
        const aa = Number(a.bottom_context?.metrics?.composite_algorithm_score);
        const bb = Number(b.bottom_context?.metrics?.composite_algorithm_score);
        return (Number.isFinite(bb) ? bb : -1) - (Number.isFinite(aa) ? aa : -1) ||
          Number(b.liquidity_quality) - Number(a.liquidity_quality) ||
          Number(b.quote_volume_24h) - Number(a.quote_volume_24h) ||
          a.symbol.localeCompare(b.symbol);
      });

    const returned = valid.slice(0, requested);
    return {
      meta: {
        live: returned.length > 0,
        paper_trading: true,
        real_order_execution: false,
        confidence_score: 'UNKNOWN',
        radar: 'BOTTOM_REVERSAL'
      },
      as_of: new Date(this.clock()).toISOString(),
      source: 'Binance Public REST',
      universe: {
        requested,
        discovered: discovery.length,
        scanned: scanned.length,
        returned: returned.length,
        eligible_spot_symbols: universe.length,
        ticker_rows: Array.isArray(tickerResponse.data) ? tickerResponse.data.length : 0,
        min_quote_volume_24h: this.config.minQuoteVolume24h,
        deep_scan_cap: discoveryLimit,
        elapsed_ms: Math.max(0, this.clock() - startedAt)
      },
      candidates: returned
    };
  }

  async scanPreMoveSymbol(ticker,rank,sources={},options={}) {
    const startedAt=this.clock();
    const symbol=String(ticker?.symbol||'').toUpperCase();
    const series={'1h':[],'15m':[]};
    const klinesSources=[];
    let depthRaw=null,depthSource=null;
    let scanError=null;
    // 200 closed 15m candles provide 50 hours for the required 48-hour aggregate while reducing payload and JSON work for every rotated pair.
    const limit15m=Math.max(200,Math.min(300,Math.trunc(Number(options.fifteenMinuteKlines)||200)));
    const requests=await Promise.allSettled([
      this.fetchSeries(symbol,'15m',limit15m),
      this.fetchDepth(symbol, 20)
    ]);
    const normalized=(result,tf)=>{
      const fetchedAt=Number(result?.receivedAt)||this.clock();
      if(result?.source)klinesSources.push(result.source);
      return Array.isArray(result?.candles)
        ?result.candles.map(c=>({...c,symbol,timeframe:tf}))
        :normalizeRawKlines(result?.data,result?.source,fetchedAt);
    };
    if(requests[0]?.status==='fulfilled'){
      series['15m']=normalized(requests[0].value,'15m');
    }else{
      scanError=scanError||requests[0]?.reason||new Error('PRE_MOVE_KLINES_FAILED:15m');
    }
    if(requests[1]?.status==='fulfilled'){
      const depth=requests[1].value;
      depthRaw=depth?.data??depth;
      depthSource=depth?.source??null;
    }else{
      scanError=scanError||requests[1]?.reason||new Error('PRE_MOVE_DEPTH_FAILED');
    }
    series['1h']=aggregateClosed15mIntoHourly(series['15m'],this.clock());
    if(series['15m'].length<180||series['1h'].length<48){
      scanError=scanError||new Error('PRE_MOVE_HOURLY_AGGREGATION_INCOMPLETE');
    }

    const completedAt=this.clock();
    const v1=validateSeries(series['1h'],'1h');
    const v15=validateSeries(series['15m'],'15m');
    const last15=latestClosed(series['15m']);
    const stale=!last15||!Number.isFinite(Number(last15.closeTime))||
      completedAt-Number(last15.closeTime)>this.config.maxTriggerAgeMs;
    const future=futureData([...series['1h'],...series['15m']],completedAt);
    const integrityIssues=(v1.issues?.length||0)+(v15.issues?.length||0);
    const hourlyCoverageValid=series['1h'].length>=48&&series['15m'].length>=180;
    const dataQuality=v1.valid&&v15.valid&&hourlyCoverageValid&&!future&&!stale
      ?Math.max(0,Math.min(100,100-Math.min(30,integrityIssues*5))):0;
    let liquidity;
    try{
      liquidity=this.computeLiquidity(depthRaw,ticker);
    }catch(error){
      scanError=scanError||error;
      liquidity={quality:0,allowed:false,reasons:['LIQUIDITY_COMPUTATION_FAILED'],spreadBps:null};
    }
    let bottomContext={available:false,metrics:{},reasons:['PRE_MOVE_BOTTOM_CONTEXT_UNAVAILABLE']};
    let preMoveContext={
      available:false,closed_candles_only:true,evidence_complete:false,
      missing_evidence:['PRE_MOVE_CANDLES_UNAVAILABLE'],stage:'NO_SETUP',already_moved:false,
      reasons:['PRE_MOVE_CANDLES_UNAVAILABLE'],components:{}
    };
    try{
      bottomContext=buildBottomMarketContext(series,ticker,completedAt,{book:depthRaw,liquidity});
      preMoveContext=buildPreMoveContext(series,{...ticker,dataQuality},completedAt,bottomContext);
    }catch(error){
      scanError=scanError||new Error('PRE_MOVE_CONTEXT_FAILED:'+String(error?.message||error));
      preMoveContext={...preMoveContext,missing_evidence:[...(preMoveContext.missing_evidence||[]),'PRE_MOVE_CONTEXT_FAILED']};
    }
    const candlesValid=v1.valid&&v15.valid&&hourlyCoverageValid&&!future&&!stale;
    const volumeGatePass=Number.isFinite(Number(ticker?.quoteVolume24h))&&Number(ticker.quoteVolume24h)>=this.config.minQuoteVolume24h;
    const dataValid=candlesValid&&!scanError&&volumeGatePass&&liquidity?.allowed===true&&
      Number(liquidity?.quality)>=this.config.minLiquidityQuality&&dataQuality>=this.config.minDataQuality;
    const source=combineSource([sources.exchangeInfo,sources.ticker,...klinesSources,depthSource]);
    const fetchAgeMs=last15&&Number.isFinite(Number(last15.closeTime))
      ?Math.max(0,completedAt-Number(last15.closeTime)):Math.max(0,completedAt-startedAt);
    return {
      symbol,rank,
      asset_class:ticker?.asset_class==='TOKENIZED_SECURITY'||isTokenizedSecurityCandidateSymbol(symbol)?'TOKENIZED_SECURITY':'CRYPTO',
      tokenized_security:ticker?.tokenized_security===true||isTokenizedSecurityCandidateSymbol(symbol),
      last_price:Number.isFinite(Number(ticker?.lastPrice))?Number(ticker.lastPrice):null,
      price_change_24h:Number(ticker?.priceChange24h),
      high_price_24h:Number.isFinite(Number(ticker?.highPrice24h))?Number(ticker.highPrice24h):null,
      low_price_24h:Number.isFinite(Number(ticker?.lowPrice24h))?Number(ticker.lowPrice24h):null,
      quote_volume_24h:Number(ticker?.quoteVolume24h)||0,
      ticker_activity_priority_selected:ticker?.ticker_activity_priority_selected===true,
      low_volume_watch_priority_selected:ticker?.low_volume_watch_priority_selected===true,
      ticker_activity:options.tickerActivity&&typeof options.tickerActivity==='object'?{
        score:Number(options.tickerActivity.score)||0,
        volume_delta_per_minute:Number(options.tickerActivity.volume_delta_per_minute)||0,
        trade_delta_per_minute:Number(options.tickerActivity.trade_delta_per_minute)||0,
        volume_acceleration_ratio:Number(options.tickerActivity.volume_acceleration_ratio)||0,
        trade_acceleration_ratio:Number(options.tickerActivity.trade_acceleration_ratio)||0,
        observed_at:Number(options.tickerActivity.observed_at)||null,
        baseline_age_ms:Number(options.tickerActivity.baseline_age_ms)||null
      }:null,
      bottom_context:bottomContext,pre_move_context:preMoveContext,
      target_plan:buildPreMoveTargetPlan(series['15m'],ticker,completedAt),
      liquidity_quality:Math.round((Number(liquidity?.quality)||0)*100)/100,
      data_quality:dataQuality,confidence_score:'UNKNOWN',market_regime:'UNKNOWN',overall_score:null,
      coverage:{
        required_timeframes:['1h','15m'],
        available_timeframes:['1h','15m'].filter(tf=>Array.isArray(series[tf])&&series[tf].length>0),
        strategy_count:0,evaluated_strategy_count:0,ratio:1
      },
      decision_band:'insufficient',signal_state:'NO_SIGNAL',direction:'NONE',best_strategy:null,
      strategies:[],accepted_strategies:[],rejected_strategies:[],insufficient_strategies:[],
      evidence:[
        {type:'market',code:'QUOTE_VOLUME_24H',value:Number(ticker?.quoteVolume24h)||0},
        {type:'market',code:'TRADE_COUNT_24H',value:Number(ticker?.tradeCount24h)||0},
        {type:'market',code:'PRICE_CHANGE_24H',value:Number(ticker?.priceChange24h)},
        {type:'quality',code:'DATA_QUALITY',value:dataQuality},
        {type:'quality',code:'LIQUIDITY_QUALITY',value:Number(liquidity?.quality)||0}
      ],
      reason_codes:[...(liquidity?.reasons||[]),...(!volumeGatePass?['BELOW_MIN_QUOTE_VOLUME']:[]),...(preMoveContext?.missing_evidence||[])],
      invalidation:stale?['DATA_STALE']:future?['FUTURE_DATA_DETECTED']:[],
      risk_flags:[...(liquidity?.reasons||[]),...(!volumeGatePass?['BELOW_MIN_QUOTE_VOLUME']:[]),...(stale?['STALE_DATA']:[]),...(future?['FUTURE_DATA']:[])],
      fast_impulse_context:{available:false,closed_candles_only:true,interval:null,candle_count:0},
      data_status:{
        data_stale:stale||future,data_valid:dataValid,candle_data_valid:candlesValid,
        volume_gate_pass:volumeGatePass,
        last_error:scanError?String(scanError?.message||scanError).slice(0,180):null,
        source,fetch_age_ms:fetchAgeMs
      },
      paper_trading:true,real_order_execution:false
    };
  }

  scanPreMove({ quote = this.config.quote, limit = 30 } = {}) {
    const normalizedQuote=String(quote||this.config.quote).trim().toUpperCase();
    const normalizedLimit=Math.min(50,Math.max(10,normalizeRadarLimit(limit,{...this.config,maxScanLimit:50,scanLimit:30})));
    const key=`pre-move:${normalizedQuote}:${normalizedLimit}`;
    return this._coalesceScan(key,()=>{
      // Start the absolute deadline before waiting for another limit/consumer to
      // release the per-quote scan queue. A stalled earlier request must not pin
      // this worker indefinitely.
      const configuredTimeout=Math.trunc(Number(this.config.preMoveScanTimeoutMs)||45_000);
      const timeoutMs=Math.max(250,Math.min(45_000,configuredTimeout));
      let deadlineAtMs=Date.now()+timeoutMs;
      const controller=new AbortController();
      let abortTimer=setTimeout(()=>controller.abort(),Math.max(1,deadlineAtMs-Date.now()));
      let scanStarted=false;
      let restoreRestControls=()=>{};
      const deadlineError=(cause=null)=>{
        const progress=cause?.scan_progress&&typeof cause.scan_progress==='object'
          ?cause.scan_progress:null;
        const causeStage=String(cause?.message||'').match(/stage=([A-Z_]+)/)?.[1]||'SCAN_OR_QUEUE';
        const detail=progress
          ?' stage='+String(progress.stage||'UNKNOWN')+
            ' symbols='+String(Number(progress.symbols_completed)||0)+'/'+String(Number(progress.symbols_total)||0)+
            (progress.last_completed_symbol?' last='+String(progress.last_completed_symbol):'')
          :' stage='+causeStage;
        const error=new Error('PRE_MOVE_SCAN_DEADLINE_EXCEEDED'+detail);
        error.name='ScanDeadlineError';
        if(progress)error.scan_progress={...progress};
        return error;
      };
      const previous=this._preMoveScanTails.get(normalizedQuote)||Promise.resolve();
      const previousReady=previous.catch(()=>{});
      const flight=awaitPreMoveScanOperation(previousReady,{
        deadlineAtMs,signal:controller.signal,stage:'WAIT_PREVIOUS_SCAN'
      }).then(async()=>{
        if(controller.signal.aborted||Date.now()>=deadlineAtMs)throw deadlineError();
        // Read shared REST controls only after the previous same-quote scan has
        // restored them. Capturing them before queue wait would accidentally
        // inherit the previous scan's already-expiring deadline.
        const activePreviousSignal=this.rest.requestAbortSignal??null;
        const activePreviousDeadline=this.rest.requestDeadlineAtMs;
        // A previous timed-out scan may still be unwinding a storage promise.
        // Its cancellation/deadline controls must not poison the next cycle.
        const previousControlsExpired=activePreviousSignal?.aborted===true||
          (Number.isFinite(Number(activePreviousDeadline))&&Number(activePreviousDeadline)>0&&
           Number(activePreviousDeadline)<=Date.now());
        const previousDeadline=previousControlsExpired?null:activePreviousDeadline;
        const previousSignal=previousControlsExpired?null:activePreviousSignal;
        const priorDeadline=Number(previousDeadline);
        if(Number.isFinite(priorDeadline)&&priorDeadline>0){
          deadlineAtMs=Math.min(deadlineAtMs,priorDeadline);
          clearTimeout(abortTimer);
          abortTimer=setTimeout(()=>controller.abort(),Math.max(1,deadlineAtMs-Date.now()));
        }
        if(controller.signal.aborted||Date.now()>=deadlineAtMs)throw deadlineError();
        this.rest.requestDeadlineAtMs=deadlineAtMs;
        this.rest.requestAbortSignal=controller.signal;
        // A late completion from an abandoned scan must never overwrite a newer
        // cycle's REST deadline/signal.
        restoreRestControls=()=>{
          if(this.rest.requestAbortSignal!==controller.signal)return;
          this.rest.requestDeadlineAtMs=previousDeadline;
          this.rest.requestAbortSignal=previousSignal;
        };
        scanStarted=true;
        const scanTask=Promise.resolve().then(()=>this._scanPreMove({
          quote:normalizedQuote,limit:normalizedLimit,signal:controller.signal,deadlineAtMs
        }));
        // The request deadline aborts its REST signal. Do not keep the entire
        // background worker locked on an adapter/storage promise that ignores it;
        // the next scan gets a fresh signal and old work cannot use it.
        scanTask.then(
          ()=>restoreRestControls(),
          ()=>restoreRestControls()
        );
        try{
          // Inner phase wrappers share the real absolute deadline and signal,
          // so they can report EXCHANGE_INFO / TICKER_24H / DEEP_SCAN progress.
          // Keep one outer orphan-work safety timer 50ms later, without sharing
          // the abort signal: an adapter that ignores cancellation must still
          // release this public flight and the per-quote queue.
          const result=await awaitPreMoveScanOperation(scanTask,{
            deadlineAtMs:deadlineAtMs+50,
            stage:'SCAN_ORPHAN_SAFETY'
          });
          if(controller.signal.aborted||Date.now()>=deadlineAtMs)throw deadlineError();
          return result;
        }catch(error){
          if(controller.signal.aborted||Date.now()>=deadlineAtMs||error?.name==='ScanDeadlineError')
            throw deadlineError(error);
          throw error;
        }
      });
      // Serialize callers through the bounded public scan lifetime. The scan's
      // AbortSignal is cancelled at the same deadline; conditional REST-control
      // restoration prevents late work from clobbering the next cycle.
      const tail=Promise.allSettled([previousReady,flight]).then(()=>undefined);
      this._preMoveScanTails.set(normalizedQuote,tail);
      tail.then(()=>{
        if(this._preMoveScanTails.get(normalizedQuote)===tail)this._preMoveScanTails.delete(normalizedQuote);
      });
      return flight.finally(()=>{
        // Once this bounded scan call settles, no downstream work may keep using
        // its REST signal. Abort unconditionally: the wrapper timeout can win the
        // event-loop race just before the AbortController timer becomes runnable.
        if(!controller.signal.aborted)controller.abort();
        clearTimeout(abortTimer);
      });
    });
  }

  async _scanPreMove({ quote = this.config.quote, limit = 30, signal = null, deadlineAtMs = null } = {}) {
    const startedAt=this.clock();
    const progress={stage:'EXCHANGE_INFO',symbols_total:0,symbols_completed:0,last_completed_symbol:null};
    const assertScanActive=()=>{
      if(signal?.aborted===true||(Number.isFinite(Number(deadlineAtMs))&&Date.now()>=Number(deadlineAtMs))){
        const error=new Error('PRE_MOVE_SCAN_DEADLINE_EXCEEDED stage='+progress.stage+
          ' symbols='+progress.symbols_completed+'/'+progress.symbols_total+
          (progress.last_completed_symbol?' last='+progress.last_completed_symbol:''));
        error.name='ScanDeadlineError';
        error.scan_progress={...progress,elapsed_ms:Math.max(0,this.clock()-startedAt)};
        throw error;
      }
    };
    const awaitScanOperation=(operation,stage)=>awaitPreMoveScanOperation(operation,{deadlineAtMs,signal,stage,progress});
    const normalizedQuote=String(quote||this.config.quote).trim().toUpperCase();
    if(!/^[A-Z]{2,10}$/.test(normalizedQuote)) throw new Error('INVALID_QUOTE');
    this._requests=new Map();

    progress.stage='EXCHANGE_INFO';
    const info=await awaitScanOperation(this.exchangeInfo(normalizedQuote),'EXCHANGE_INFO');
    assertScanActive();
    const universe=buildSpotUniverse(info.data,normalizedQuote);
    progress.stage='TICKER_24H';
    const tickerResponse=await awaitScanOperation(this.ticker24h(),'TICKER_24H');
    assertScanActive();
    const tickerCapturedAt=this.clock();
    const eligibleTickerSymbols=new Set(universe.map(x=>x.symbol));
    const rawTickerRows=Array.isArray(tickerResponse.data)?tickerResponse.data:[];
    const normalizedTickerRows=rawTickerRows
      .map(x=>normalizeTickerRow(x,normalizedQuote))
      .filter(x=>x&&eligibleTickerSymbols.has(x.symbol));
    const tickerSymbolsWithRows=new Set(normalizedTickerRows.map(x=>x.symbol));
    const tickerRowsWithActivity=normalizedTickerRows.filter(x=>
      Number(x.quoteVolume24h)>0||Number(x.tradeCount24h)>0
    ).length;
    const rankableDiscoverySymbols=normalizedTickerRows.filter(x=>
      (x.symbol==='BTCUSDT'||isSpotMonitorCandidateSymbol(x.symbol))&&
      (Number(x.quoteVolume24h)>0||Number(x.tradeCount24h)>0)
    ).length;
    const tickerActivityRows=normalizedTickerRows.filter(x=>
      x.symbol==='BTCUSDT'||isDirectionalCandidateSymbol(x.symbol)
    );
    const tickerActivityBaselineKey=`RADARX:PRE_MOVE_TICKER_ACTIVITY_BASELINE:V1:${normalizedQuote}`;
    let tickerActivityBaseline=null;
    const tickerActivityStoreReady=typeof this.rotationStateStore?.getDedupKey==='function'&&
      typeof this.rotationStateStore?.putDedupKey==='function';
    if(tickerActivityStoreReady){
      try{
        progress.stage='READ_ACTIVITY_BASELINE';
        tickerActivityBaseline=await awaitScanOperation(
          this.rotationStateStore.getDedupKey(tickerActivityBaselineKey),'READ_ACTIVITY_BASELINE'
        );
        assertScanActive();
      }catch(error){
        if(error?.name==='ScanDeadlineError')throw error;
      }
    }
    const tickerActivitySignals=buildPreMoveTickerActivitySignals(
      tickerActivityRows,tickerActivityBaseline,tickerCapturedAt
    );
    const normalizedLimit=Math.min(50,Math.max(10,normalizeRadarLimit(limit,{...this.config,maxScanLimit:50,scanLimit:30})));
    // This screen uses only the timeframes needed for early-flow evidence (1h + 15m)
    // and the order book; it does not run the unrelated general 20-strategy pipeline.
    // A rotating second half broadens coverage without repeatedly deep-scanning only the same top symbols.
    // Preserve the public ten-symbol hard cap, while the hosted worker deep-scans
    // six pairs per cycle to finish within its 45s deadline on the small CPU tier.
    // The durable cursor and ticker-activity lane preserve wider-market coverage.
    const configuredCycleLimit=Math.max(6,Math.min(
      PRE_MOVE_HOSTED_MAX_DEEP_SCAN_PER_CYCLE,
      Math.trunc(Number(this.config.preMoveCycleScanLimit)||PRE_MOVE_HOSTED_MAX_DEEP_SCAN_PER_CYCLE)
    ));
    const discoveryLimit=Math.min(configuredCycleLimit,normalizedLimit);
    progress.stage='DISCOVERY';
    const rotationKey=`RADARX:PRE_MOVE_ROTATION_CURSOR:V1:${normalizedQuote}`;
    let rotationCycle=0;
    let rotationCursorOffset=0;
    let lowVolumeWatchRotationOffset=0;
    let rotationCursorSource='PROCESS_MEMORY_FALLBACK';
    const rotationStoreReady=typeof this.rotationStateStore?.getDedupKey==='function' &&
      typeof this.rotationStateStore?.putDedupKey==='function';
    if(rotationStoreReady){
      try{
        progress.stage='READ_ROTATION_CURSOR';
        const saved=await awaitScanOperation(
          this.rotationStateStore.getDedupKey(rotationKey),'READ_ROTATION_CURSOR'
        );
        assertScanActive();
        const next=Number(saved?.next_cycle);
        rotationCycle=Number.isSafeInteger(next)&&next>=0?next:0;
        const savedOffset=Number(saved?.next_rotation_offset);
        // Migrate the original cycle-only cursor once. Build 224's previous
        // fixed rotation lane used 40 deep slots, 4 pinned rows and 3 burst rows.
        const legacyWidth=Math.max(1,discoveryLimit-Math.ceil(discoveryLimit*0.10)-3);
        rotationCursorOffset=Number.isSafeInteger(savedOffset)&&savedOffset>=0
          ?savedOffset:rotationCycle*legacyWidth;
        const savedLowVolumeOffset=Number(saved?.next_low_volume_watch_rotation_offset);
        lowVolumeWatchRotationOffset=Number.isSafeInteger(savedLowVolumeOffset)&&savedLowVolumeOffset>=0
          ?savedLowVolumeOffset:rotationCycle;
        rotationCursorSource='DURABLE_STORE';
      }catch(error){
        if(error?.name==='ScanDeadlineError')throw error;
        rotationCycle=Math.max(0,Math.trunc(Number(this._preMoveRotationCycle)||0));
        rotationCursorOffset=Math.max(0,Math.trunc(Number(this._preMoveRotationOffset)||0));
        lowVolumeWatchRotationOffset=Math.max(0,Math.trunc(Number(this._preMoveLowVolumeWatchRotationOffset)||0));
        rotationCursorSource='PROCESS_MEMORY_FALLBACK';
      }
    }else{
      rotationCycle=Math.max(0,Math.trunc(Number(this._preMoveRotationCycle)||0));
      rotationCursorOffset=Math.max(0,Math.trunc(Number(this._preMoveRotationOffset)||0));
      lowVolumeWatchRotationOffset=Math.max(0,Math.trunc(Number(this._preMoveLowVolumeWatchRotationOffset)||0));
    }
    // With a single deep slot, reserving a pinned row would starve the durable
    // rotation lane. Let the activity-priority/rotation ranker select that slot.
    const preMovePinnedFraction=discoveryLimit>1?0.10:0;
    const preMoveActivityPrioritySlots=8;
    const discoveryOptions={
      minQuoteVolume24h:this.config.minQuoteVolume24h,
      limit:discoveryLimit,
      activitySignals:tickerActivitySignals,
      pinnedFraction:preMovePinnedFraction,
      activityPriorityLimit:preMoveActivityPrioritySlots,
      lowVolumeWatchRotationOffset
    };
    // Determine the real size of the rotating lane before selecting its offset.
    // Activity priority slots are a maximum, not a fixed reservation: when fewer
    // genuine bursts exist, their unused slots return to fair market rotation.
    const discoveryProbe=rankPreMoveTickerRows(tickerResponse.data,universe,{
      ...discoveryOptions,rotationOffset:0
    });
    const pinnedCount=Math.min(Math.ceil(discoveryLimit*preMovePinnedFraction),discoveryProbe.length);
    const activityPrioritySelected=discoveryProbe.filter(row=>row.ticker_activity_priority_selected===true).length;
    const rotatingWidth=Math.max(1,discoveryProbe.length-pinnedCount-activityPrioritySelected);
    // Keep a cumulative offset: the activity lane can consume a different number
    // of rows each cycle, so multiplying cycle number by today's width can overlap
    // yesterday's rotating slice or skip symbols.
    const rotationOffset=rotationCursorOffset;
    const discovery=rotationOffset===0?discoveryProbe:rankPreMoveTickerRows(
      tickerResponse.data,universe,{...discoveryOptions,rotationOffset}
    );
    const rotationAdvanceCount=Math.max(0,Math.trunc(Number(discovery.rotation_advance_count)||0));
    const lowVolumeWatchRotationAdvanceCount=Math.max(
      0,Math.trunc(Number(discovery.low_volume_watch_rotation_advance_count)||0)
    );
    // Each pair requests 15m klines and order-book depth. Keep both the batch
    // size and in-flight fan-out bounded for the 0.5-CPU DHDTech service.
    // Wider market coverage is maintained by the persisted cursor and ticker activity lane.
    const preMoveConcurrency=Math.min(PRE_MOVE_MAX_CONCURRENT_DEEP_SCANS,Math.max(1,discovery.length));
    progress.stage='DEEP_SCAN';
    progress.symbols_total=discovery.length;
    const scanned=await awaitScanOperation(boundedMap(
      discovery,
      preMoveConcurrency,
      async(ticker,i)=>{
        try{
          return await this.scanPreMoveSymbol(
            ticker,
            i+1,
            {exchangeInfo:info.source,ticker:tickerResponse.source},
            {tickerActivity:tickerActivitySignals.get(String(ticker?.symbol||'').toUpperCase())||null}
          );
        }finally{
          progress.symbols_completed+=1;
          progress.last_completed_symbol=String(ticker?.symbol||'').toUpperCase()||null;
        }
      }
    ),'DEEP_SCAN');
    assertScanActive();
    // Use every fresh, valid candle set for market context, including low-volume
    // pairs. Keep the alert-eligible subset separate so low liquidity cannot
    // silently become an actionable signal.
    const observed=scanned.filter(Boolean).filter(x=>
      x.data_status?.candle_data_valid===true&&
      Number(x.data_quality)>=this.config.minDataQuality&&
      typeof x.pre_move_context?.session_return_pct==='number'&&
      Number.isFinite(x.pre_move_context.session_return_pct)
    );
    const valid=observed.filter(x=>x.data_status?.data_valid===true);
    const returns=observed.map(x=>Number(x.pre_move_context.session_return_pct)).filter(Number.isFinite);
    const marketMedianReturn=returns.length?([...returns].sort((a,b)=>a-b)[Math.floor(returns.length/2)]):null;
    const btcReturn=Number(observed.find(x=>x.symbol==='BTCUSDT')?.pre_move_context?.session_return_pct);
    const positiveCount=returns.filter(x=>x>0).length;
    const enriched=observed.map(x=>{
      const ctx=x.pre_move_context;
      const relReturn=Number.isFinite(marketMedianReturn)?Number(ctx.session_return_pct)-marketMedianReturn:null;
      const relScore=Number.isFinite(relReturn)?clamp(50+relReturn*18):Number.isFinite(btcReturn)?clamp(50+(Number(ctx.session_return_pct)-btcReturn)*18):50;
      const components={...ctx.components,relative_strength:relScore};
      const score=scorePreMoveComponents(components);
      const alreadyMoved=ctx.already_moved===true;
      const structureGatePassed=ctx.structure_gate_passed===true||ctx.structure_confirmed===true;
      const earlyConditions=ctx.evidence_complete===true&&ctx.flow_transition_confirmed===true&&
        ctx.price_window_valid===true&&structureGatePassed&&
        Number(ctx.session_return_pct)>=0&&Number(ctx.session_return_pct)<=6;
      const stage=alreadyMoved?'ALREADY_MOVED':
        !earlyConditions?'NO_SETUP':
        score>=82&&Number(ctx.session_return_pct)<=4.5?'READY':
        score>=72?'EARLY_WAKE':
        score>=62?'QUIET_BUILD':'NO_SETUP';
      const reasons=[...(ctx.reasons||[])];
      if(Number.isFinite(relReturn)&&relReturn>=1&&!reasons.includes('RELATIVE_STRENGTH'))reasons.push('RELATIVE_STRENGTH');
      const targetPlanActionable=x.data_status?.data_valid===true&&earlyConditions&&!alreadyMoved&&
        !['ALREADY_MOVED','NO_SETUP'].includes(stage)&&x.target_plan?.valid===true&&x.target_plan?.reward_risk_ok===true;
      return {...x,target_plan:{...(x.target_plan||{}),actionable:targetPlanActionable,
        status:targetPlanActionable?'PAPER_PLAN_ONLY':'WATCH_ONLY_ESTIMATE'},pre_move_context:{
        ...ctx,
        market_median_return_pct:Number.isFinite(marketMedianReturn)?marketMedianReturn:null,
        relative_strength_vs_market_pct:Number.isFinite(relReturn)?relReturn:null,
        relative_strength_vs_btc_pct:Number.isFinite(btcReturn)?Number(ctx.session_return_pct)-btcReturn:null,
        components,
        score:Math.round(clamp(score)*10)/10,
        stage,
        reasons:[...new Set(reasons)]
      }};
    }).sort((a,b)=>Number(b.pre_move_context.score)-Number(a.pre_move_context.score)||Number(a.pre_move_context.session_return_pct)-Number(b.pre_move_context.session_return_pct));
    // Exclude overextended symbols before applying the final result limit. Filtering only
    // in the client can otherwise allow the backend's top-N list to be filled with late movers.
    assertScanActive();
    let tickerActivityBaselinePersisted=false;
    let tickerActivityBaselineError=null;
    if(tickerActivityStoreReady&&tickerActivityRows.length){
      try{
        const rows={};
        for(const row of tickerActivityRows){
          rows[row.symbol]={quote_volume_24h:row.quoteVolume24h,trade_count_24h:row.tradeCount24h};
        }
        const previousSnapshots=Array.isArray(tickerActivityBaseline?.snapshots)?tickerActivityBaseline.snapshots:[];
        const previous=previousSnapshots
          .filter(x=>Number.isFinite(Number(x?.captured_at))&&Number(x.captured_at)<tickerCapturedAt&&
            tickerCapturedAt-Number(x.captured_at)<=10*60_000&&x?.rows&&typeof x.rows==='object')
          .sort((a,b)=>Number(b.captured_at)-Number(a.captured_at))[0]||null;
        progress.stage='PERSIST_ACTIVITY_BASELINE';
        await awaitScanOperation(this.rotationStateStore.putDedupKey(tickerActivityBaselineKey,{
          version:1,
          snapshots:[{captured_at:tickerCapturedAt,rows},...(previous?[previous]:[])]
        }),'PERSIST_ACTIVITY_BASELINE');
        assertScanActive();
        tickerActivityBaselinePersisted=true;
      }catch(error){
        if(error?.name==='ScanDeadlineError')throw error;
        tickerActivityBaselineError=String(error?.message??error).slice(0,160);
      }
    }
    const actionable=enriched.filter(x=>x.data_status?.data_valid===true&&
      x.pre_move_context.evidence_complete===true&&
      x.pre_move_context.flow_transition_confirmed===true&&x.pre_move_context.price_window_valid===true&&
      (x.pre_move_context.structure_gate_passed===true||x.pre_move_context.structure_confirmed===true)&&
      x.pre_move_context.already_moved!==true&&
      !['ALREADY_MOVED','NO_SETUP'].includes(x.pre_move_context.stage)&&x.target_plan?.actionable===true);
    const watchCandidates=buildPreMoveWatchCandidates(enriched,{
      minQuoteVolume24h:this.config.minQuoteVolume24h,
      minLiquidityQuality:this.config.minLiquidityQuality,
      minDataQuality:this.config.minDataQuality
    });
    // Diagnostic-only audit of the strongest fresh, non-extended rows.
    // This does not feed the actionable candidate list or any phone notification path.
    const nearMissAudit=enriched
      .filter(x=>!actionable.some(a=>a.symbol===x.symbol)&&
        x.data_status?.candle_data_valid===true&&x.data_status?.data_stale!==true&&
        x.pre_move_context?.already_moved!==true&&Math.abs(Number(x.price_change_24h))<20)
      .map(x=>{
        const p=x.pre_move_context||{},c=p.components||{},blockers=[];
        const add=(passed,code)=>{if(!passed)blockers.push(code);};
        add(p.evidence_complete===true,'EVIDENCE_INCOMPLETE');
        add(p.closed_candles_only===true,'CLOSED_CANDLE_GUARD_FAILED');
        add(Number(p.volume_acceleration)>=1.12,'VOLUME_ACCELERATION_NOT_CONFIRMED');
        add(Number(p.trade_acceleration)>=1.05,'TRADE_ACCELERATION_NOT_CONFIRMED');
        add(Number(p.taker_buy_ratio)>=0.53&&Number(p.taker_buy_acceleration)>=0.01,'BUY_FLOW_NOT_CONFIRMED');
        add(Number(p.mean_close_location)>=0.54,'BUYER_CANDLE_CLOSES_NOT_CONFIRMED');
        add(Number(p.one_hour_return_pct)>=0.15&&Number(p.one_hour_return_pct)<=4.5,'PRICE_WINDOW_NOT_CONFIRMED');
        add(p.flow_led_expansion_confirmed===true||Number(c.squeeze)>=55,'COMPRESSION_NOT_CONFIRMED');
        add(Number(c.structure)>=60,'STRUCTURE_NOT_CONFIRMED');
        add(Number(c.buying_pressure)>=60,'BUYING_PRESSURE_NOT_CONFIRMED');
        add(Number(p.session_return_pct)>=0&&Number(p.session_return_pct)<=6,'SESSION_MOVE_NOT_CONFIRMED');
        add(Number(p.score)>=62,'SCORE_BELOW_ACTIONABLE_THRESHOLD');
        add(x.data_status?.data_valid===true,'DATA_OR_LIQUIDITY_GATE_NOT_PASSED');
        add(x.target_plan?.reward_risk_ok===true,'TARGET_RISK_REWARD_NOT_CONFIRMED');
        return {
          symbol:String(x.symbol||'UNKNOWN'),
          diagnostic_only:true,
          watch_only:true,
          alert_eligible:false,
          stage:String(p.stage||'NO_SETUP'),
          flow_led_expansion_confirmed:p.flow_led_expansion_confirmed===true,
          structure_gate_passed:p.structure_gate_passed===true||p.structure_confirmed===true,
          score:Number.isFinite(Number(p.score))?Number(p.score):null,
          price_change_24h:Number.isFinite(Number(x.price_change_24h))?Number(x.price_change_24h):null,
          session_return_pct:Number.isFinite(Number(p.session_return_pct))?Number(p.session_return_pct):null,
          market_median_return_pct:Number.isFinite(Number(p.market_median_return_pct))?Number(p.market_median_return_pct):null,
          relative_strength_vs_market_pct:Number.isFinite(Number(p.relative_strength_vs_market_pct))?Number(p.relative_strength_vs_market_pct):null,
          relative_strength_vs_btc_pct:Number.isFinite(Number(p.relative_strength_vs_btc_pct))?Number(p.relative_strength_vs_btc_pct):null,
          one_hour_return_pct:Number.isFinite(Number(p.one_hour_return_pct))?Number(p.one_hour_return_pct):null,
          volume_acceleration:Number.isFinite(Number(p.volume_acceleration))?Number(p.volume_acceleration):null,
          trade_acceleration:Number.isFinite(Number(p.trade_acceleration))?Number(p.trade_acceleration):null,
          taker_buy_ratio:Number.isFinite(Number(p.taker_buy_ratio))?Number(p.taker_buy_ratio):null,
          taker_buy_acceleration:Number.isFinite(Number(p.taker_buy_acceleration))?Number(p.taker_buy_acceleration):null,
          mean_close_location:Number.isFinite(Number(p.mean_close_location))?Number(p.mean_close_location):null,
          compression:Number.isFinite(Number(c.squeeze))?Number(c.squeeze):null,
          structure:Number.isFinite(Number(c.structure))?Number(c.structure):null,
          buying_pressure:Number.isFinite(Number(c.buying_pressure))?Number(c.buying_pressure):null,
          data_quality:Number.isFinite(Number(x.data_quality))?Number(x.data_quality):null,
          liquidity_quality:Number.isFinite(Number(x.liquidity_quality))?Number(x.liquidity_quality):null,
          quote_volume_24h:Number.isFinite(Number(x.quote_volume_24h))?Number(x.quote_volume_24h):null,
          data_valid:x.data_status?.data_valid===true,
          blocker_codes:[...new Set(blockers)]
        };
      })
      .sort((a,b)=>(Number(b.score)||0)-(Number(a.score)||0)||
        (Number(a.session_return_pct)||0)-(Number(b.session_return_pct)||0))
      .slice(0,10);
    const evidenceIncompleteExcluded=observed.filter(x=>x.pre_move_context.evidence_complete!==true).length;
    const extendedExcluded=enriched.filter(x=>x.pre_move_context.already_moved===true||x.pre_move_context.stage==='ALREADY_MOVED').length;
    const noSetupExcluded=enriched.filter(x=>x.pre_move_context.stage==='NO_SETUP').length;
    const returned=actionable.slice(0,Math.min(10,normalizedLimit));
    assertScanActive();
    let rotationCursorPersisted=false;
    if(rotationCursorSource==='DURABLE_STORE'){
      try{
        // Advance only after a completed scan. An interrupted scan retries the same
        // slice instead of silently skipping coverage on the next worker start.
        progress.stage='PERSIST_ROTATION_CURSOR';
        await awaitScanOperation(this.rotationStateStore.putDedupKey(rotationKey,{
          next_cycle:rotationCycle+1,
          next_rotation_offset:rotationOffset+rotationAdvanceCount,
          next_low_volume_watch_rotation_offset:lowVolumeWatchRotationOffset+lowVolumeWatchRotationAdvanceCount,
          version:3,updated_at:this.clock()
        }),'PERSIST_ROTATION_CURSOR');
        assertScanActive();
        rotationCursorPersisted=true;
      }catch(error){
        if(error?.name==='ScanDeadlineError')throw error;
        throw new Error('PRE_MOVE_ROTATION_CURSOR_PERSIST_FAILED:'+String(error?.message||error).slice(0,160));
      }
    }else{
      // Do not move the in-memory cursor before a scan completes successfully.
      this._preMoveRotationCycle=rotationCycle+1;
      this._preMoveRotationOffset=rotationOffset+rotationAdvanceCount;
      this._preMoveLowVolumeWatchRotationOffset=lowVolumeWatchRotationOffset+lowVolumeWatchRotationAdvanceCount;
    }
    return {
      meta:{live:observed.length>0,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',radar:'PRE_MOVE'},
      as_of:new Date(this.clock()).toISOString(),
      source:'Binance Public REST',
      session:{timezone:'Asia/Aden',window:'04:00 local → latest closed candle',market_median_return_pct:marketMedianReturn,btc_return_pct:Number.isFinite(btcReturn)?btcReturn:null,positive_breadth_pct:returns.length?positiveCount/returns.length*100:null},
      universe:{requested:normalizedLimit,per_cycle_scan_cap:PRE_MOVE_MAX_DEEP_SCAN_PER_CYCLE,discovered:discovery.length,deep_scanned:scanned.length,scanned:valid.length,valid_data:valid.length,observed_candle_data:observed.length,watch_only:watchCandidates.length,evidence_incomplete_excluded:evidenceIncompleteExcluded,extended_excluded:extendedExcluded,no_setup_excluded:noSetupExcluded,actionable:actionable.length,returned:returned.length,eligible_spot_symbols:universe.length,min_quote_volume_24h:this.config.minQuoteVolume24h,discovery_volume_floor:0,ticker_rows_received:rawTickerRows.length,ticker_rows_valid:normalizedTickerRows.length,eligible_symbols_with_ticker:tickerSymbolsWithRows.size,eligible_symbols_missing_ticker:Math.max(0,universe.length-tickerSymbolsWithRows.size),ticker_rows_with_activity:tickerRowsWithActivity,rankable_discovery_symbols:rankableDiscoverySymbols,configured_cycle_scan_limit:configuredCycleLimit,deep_scan_limit:discoveryLimit,hosted_cycle_scan_cap:PRE_MOVE_HOSTED_MAX_DEEP_SCAN_PER_CYCLE,public_deep_scan_hard_cap:PRE_MOVE_MAX_DEEP_SCAN_PER_CYCLE,rotation_cycle:rotationCycle,rotation_offset:rotationOffset,rotation_width:rotatingWidth,rotation_advance_count:rotationAdvanceCount,pinned_fraction:preMovePinnedFraction,activity_priority_slots:preMoveActivityPrioritySlots,ticker_activity_priority_selected:discovery.filter(x=>x.ticker_activity_priority_selected===true).length,low_volume_watch_priority_selected:discovery.filter(x=>x.low_volume_watch_priority_selected===true).length,ticker_activity_priority_symbols:discovery.filter(x=>x.ticker_activity_priority_selected===true).map(x=>x.symbol),low_volume_watch_priority_symbols:discovery.filter(x=>x.low_volume_watch_priority_selected===true).map(x=>x.symbol),rotation_cursor_source:rotationCursorSource,rotation_cursor_persisted:rotationCursorPersisted,
        low_volume_watch_rotation_offset:lowVolumeWatchRotationOffset,
        low_volume_watch_rotation_advance_count:lowVolumeWatchRotationAdvanceCount,
        low_volume_watch_rotation_pool_size:Number(discovery.low_volume_watch_rotation_pool_size)||0,
        low_volume_watch_rotation_selected_symbol:discovery.low_volume_watch_rotation_selected_symbol??null,
        rotation_sequence:'COMPLETED_SCAN_CURSOR_V1',coverage_mode:'PINNED_PLUS_ROTATING_V2',
        ticker_activity_signal_count:tickerActivitySignals.size,ticker_activity_baseline_source:tickerActivityStoreReady?'DURABLE_STORE':'UNAVAILABLE',ticker_activity_baseline_persisted:tickerActivityBaselinePersisted,ticker_activity_baseline_error:tickerActivityBaselineError,elapsed_ms:Math.max(0,this.clock()-startedAt)},
      candidates:returned,
      watch_candidates:watchCandidates.slice().sort((a,b)=>Number(b.pre_move_context.score)-Number(a.pre_move_context.score)||Number(a.pre_move_context.session_return_pct)-Number(b.pre_move_context.session_return_pct)).slice(0,10),
      near_miss_audit:nearMissAudit
    };
  }

  scan({ quote = this.config.quote, limit = this.config.scanLimit } = {}) {
    const normalizedQuote = String(quote || this.config.quote).trim().toUpperCase();
    const normalizedLimit = normalizeRadarLimit(limit, this.config);
    const key = `market:${normalizedQuote}:${normalizedLimit}`;
    return this._coalesceScan(key, () => this._scan({ quote, limit }));
  }

  async _coalesceScan(key, operation) {
    const pending = this._scanFlights.get(key);
    if (pending) return pending;
    const task = Promise.resolve().then(operation);
    this._scanFlights.set(key, task);
    try {
      return await task;
    } finally {
      if (this._scanFlights.get(key) === task) this._scanFlights.delete(key);
    }
  }

  async _scan({ quote = this.config.quote, limit = this.config.scanLimit } = {}) {
    const startedAt = this.clock();
    const normalizedQuote = String(quote || this.config.quote).trim().toUpperCase();
    if (!/^[A-Z]{2,10}$/.test(normalizedQuote)) throw new Error('INVALID_QUOTE');

    this._requests = new Map();

    const info = await this.exchangeInfo(normalizedQuote);
    const universe = buildSpotUniverse(info.data, normalizedQuote);

    const tickerResponse = await this.ticker24h();
    const ranked = rankTickerRows(
      tickerResponse.data,
      universe,
      {
        minQuoteVolume24h: this.config.minQuoteVolume24h,
        limit: normalizeRadarLimit(limit, this.config)
      }
    );

    const selected = ranked.slice(0, normalizeRadarLimit(limit, this.config));
    const seen = new Set();
    const deduped = selected.filter(x => {
      if (seen.has(x.symbol)) return false;
      seen.add(x.symbol);
      return true;
    });

    const scanned = await boundedMap(
      deduped,
      this.config.deepConcurrency,
      (ticker, i) => this.scanSymbol(ticker, i + 1, {
        exchangeInfo: info.source,
        ticker: tickerResponse.source
      })
    );

    const usable = scanned
      .filter(Boolean)
      .sort((a, b) => {
        const sa = Number.isFinite(a.overall_score) ? a.overall_score : -1;
        const sb = Number.isFinite(b.overall_score) ? b.overall_score : -1;
        return sb - sa ||
          b.liquidity_quality - a.liquidity_quality ||
          b.quote_volume_24h - a.quote_volume_24h ||
          a.symbol.localeCompare(b.symbol);
      })
      .map((x, i) => ({ ...x, rank: i + 1 }));

    const returned = usable.slice(0, this.config.returnLimit);
    return {
      meta: {
        live: returned.some(x => x.data_status.data_valid === true),
        paper_trading: true,
        real_order_execution: false,
        confidence_score: 'UNKNOWN',
        strategy_count: listActiveStrategies().length
      },
      as_of: new Date(this.clock()).toISOString(),
      source: 'Binance Public REST',
      universe: {
        requested: normalizeRadarLimit(limit, this.config),
        scanned: deduped.length,
        returned: returned.length,
        eligible_spot_symbols: universe.length,
        ticker_rows: Array.isArray(tickerResponse.data) ? tickerResponse.data.length : 0,
        min_quote_volume_24h: this.config.minQuoteVolume24h
      },
      candidates: returned,
      diagnostics: {
        duration_ms: Math.max(0, this.clock() - startedAt),
        deep_concurrency: this.config.deepConcurrency,
        max_scan_limit: this.config.maxScanLimit,
        retry_attempts: this.config.retryAttempts
      }
    };
  }
}
