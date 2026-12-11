import {resolvePort,resolveHost} from './runtime.mjs';
import {parseFcmServiceAccount} from './push/fcm-service-account.mjs';

const int = (v, d) => Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : d;
const boundedInt = (v, d, min, max) => Math.max(min, Math.min(max, int(v, d)));
const float = (v, d) => Number.isFinite(Number(v)) ? Number(v) : d;
const list = (v, d) => {
  const a = String(v ?? '').split(',').map(x => x.trim()).filter(Boolean);
  return a.length ? a : d;
};

// Binance's dedicated public market-data REST endpoint is the only automatic
// default. Other official mirrors remain allowlisted but require explicit operator
// opt-in through BINANCE_REST_URLS; a transient primary failure must not silently
// send this service to a mirror that can return a regional HTTP 451.
export const DEFAULT_PUBLIC_SPOT_REST_URLS = Object.freeze([
  'https://data-api.binance.vision'
]);
const APPROVED_PUBLIC_SPOT_REST_HOSTS = new Set([
  'data-api.binance.vision','api-gcp.binance.com','api.binance.com',
  'api1.binance.com','api2.binance.com','api3.binance.com','api4.binance.com'
]);
export function resolvePublicSpotRestUrls(env=process.env, additionalUrls=[]){
  const configured=String(env.BINANCE_REST_URLS??'').split(',').map(x=>x.trim()).filter(Boolean);
  const extra=Array.isArray(additionalUrls)?additionalUrls:[];
  const accepted=[];
  for(const raw of [...DEFAULT_PUBLIC_SPOT_REST_URLS,...configured,...extra]){
    try{
      const url=new URL(String(raw??'').trim());
      if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||
         !['','/'].includes(url.pathname)||!APPROVED_PUBLIC_SPOT_REST_HOSTS.has(url.hostname.toLowerCase()))continue;
      if(!accepted.includes(url.origin))accepted.push(url.origin);
    }catch{}
  }
  return accepted;
}

// Pre-Move and the 20-analyst discovery engine run under hard whole-scan deadlines.
// The default list contains only the dedicated public-data host. An additional
// official mirror is used only when an operator explicitly adds it to the approved
// URL list; HTTP 451 remains a process-wide fail-closed condition.
export function resolveFastPublicSpotRestUrls(urls=[], currentBaseIndex=0){
  const input=Array.isArray(urls)
    ?urls.map(value=>String(value??'').trim().replace(/\/+$/,''))
    :[];
  const official=new Set([...APPROVED_PUBLIC_SPOT_REST_HOSTS].map(host=>'https://'+host));
  const ordered=[...new Set(input.filter(value=>official.has(value)))];
  // An injected/custom Rest adapter may intentionally expose no baseUrls (for
  // example a fixture or a host-managed proxy). Do not replace such an adapter
  // with a new global-fetch Binance client; let the caller keep its adapter.
  if(ordered.length===0)return [];
  // Keep the dedicated public-data endpoint first. Additional approved mirrors
  // are considered only when explicitly present in the supplied URL list.
  // currentBaseIndex remains accepted for API compatibility.
  const preferred=DEFAULT_PUBLIC_SPOT_REST_URLS;
  const selected=preferred.filter(value=>ordered.includes(value));
  for(const value of ordered){
    if(!selected.includes(value))selected.push(value);
  }
  return selected.slice(0,2);
}

// Backwards-compatible name for callers that specifically refer to Pre-Move.
export const resolvePreMoveSpotRestUrls = resolveFastPublicSpotRestUrls;

export const DEFAULT_PUBLIC_SPOT_WS_URLS = Object.freeze([
  'wss://data-stream.binance.vision/stream'
]);
// The general Spot stream host may be region-restricted on hosted egress.
// Keep it available only as an explicit operator override, never as automatic fallback.
const APPROVED_PUBLIC_SPOT_WS_URLS = new Set([
  ...DEFAULT_PUBLIC_SPOT_WS_URLS,
  'wss://stream.binance.com:9443/stream'
]);
export function resolvePublicSpotWsUrls(env=process.env){
  const configured=String(env.BINANCE_WS_URLS??'').split(',').map(x=>x.trim()).filter(Boolean);
  const accepted=[];
  for(const raw of [...DEFAULT_PUBLIC_SPOT_WS_URLS,...configured]){
    try{
      const url=new URL(String(raw??'').trim());
      const canonical=url.origin+url.pathname.replace(/\/+$/,'');
      if(url.protocol!=='wss:'||url.username||url.password||url.search||url.hash||
         !APPROVED_PUBLIC_SPOT_WS_URLS.has(canonical))continue;
      if(!accepted.includes(canonical))accepted.push(canonical);
    }catch{}
  }
  return accepted;
}

export function resolveRadarEnvironment(env=process.env){
  const explicit=String(env.RADARX_ENV??'').trim();
  const nodeEnvironment=String(env.NODE_ENV??'').trim();
  return (explicit||nodeEnvironment||'development').toLowerCase();
}

export function resolveRadarAutostart(env=process.env){
  const explicit=env.RADARX_RADARS_AUTOSTART;
  if(explicit!==undefined&&String(explicit).trim()!=='')return String(explicit).trim().toLowerCase()==='true';
  const productionMarkers=[env.RADARX_ENV,env.NODE_ENV,env.RAILWAY_ENVIRONMENT,env.RAILWAY_ENVIRONMENT_NAME]
    .map(x=>String(x??'').trim().toLowerCase());
  return productionMarkers.some(x=>x==='production'||x==='prod');
}

export function resolvePushProvider(env=process.env){
  const explicit=String(env.RADARX_PUSH_PROVIDER??'').trim().toLowerCase();
  if(explicit)return explicit;
  const serviceAccount=parseFcmServiceAccount(env.FCM_SERVICE_ACCOUNT_JSON);
  const fcmProject=String(env.FCM_PROJECT_ID||serviceAccount?.project_id||'').trim();
  const fcmReady=Boolean(fcmProject&&serviceAccount);
  if(fcmReady)return 'fcm';
  const webPushReady=Boolean(String(env.VAPID_SUBJECT??'').trim()&&String(env.VAPID_PUBLIC_KEY??'').trim()&&String(env.VAPID_PRIVATE_KEY??'').trim());
  if(webPushReady)return 'webpush';
  return 'none';
}

export const CONFIG = Object.freeze({
  environment: resolveRadarEnvironment(process.env),
  // Null preserves the historical default: autostart outside staging; true explicitly opts staging into live radar workers; false disables them.
  radarControl: { autostart: process.env.RADARX_RADARS_AUTOSTART == null || String(process.env.RADARX_RADARS_AUTOSTART).trim() === '' ? null : String(process.env.RADARX_RADARS_AUTOSTART).trim().toLowerCase() === 'true' },
  confidenceMode: String(process.env.RADARX_CONFIDENCE_MODE ?? 'UNKNOWN').toUpperCase(),
  host: resolveHost(process.env),
  port: resolvePort(process.env),
  symbols: list(process.env.RADARX_SYMBOLS, ['BTCUSDT','ETHUSDT']).map(x => x.toUpperCase()),
  timeframes: ['4h','1h','15m'],
  websocket: {
    // RadarX consumes public Spot market data, not user-data streams.
    // Binance documents data-stream.binance.vision for public market-data streams.
    urls: resolvePublicSpotWsUrls(),
    initialBackoffMs: int(process.env.RADARX_WS_BACKOFF_MS, 1000),
    maxBackoffMs: int(process.env.RADARX_WS_MAX_BACKOFF_MS, 60000),
    jitterRatio: float(process.env.RADARX_WS_JITTER, 0.2),
    heartbeatTimeoutMs: int(process.env.RADARX_WS_HEARTBEAT_TIMEOUT_MS, 30000),
    maxConnectionMs: int(process.env.RADARX_WS_MAX_CONNECTION_MS, 23 * 60 * 60 * 1000)
  },
  rest: {
    // RadarX uses public Spot market-data REST paths only (/api/v3/*).
    // Prefer Binance's documented market-data-only REST endpoint.
    urls: resolvePublicSpotRestUrls(process.env),
    timeoutMs: int(process.env.RADARX_REST_TIMEOUT_MS, 9000),
    minIntervalMs: int(process.env.RADARX_REST_MIN_INTERVAL_MS, 100),
    maxRequestsPerMinute: int(process.env.RADARX_REST_MAX_REQUESTS_PER_MINUTE, 240)
  },
  monitoring: {
    bootstrapKlines: int(process.env.RADARX_BOOTSTRAP_KLINES, 250),
    repairKlines: int(process.env.RADARX_REPAIR_KLINES, 300),
    periodicRepairMs: int(process.env.RADARX_PERIODIC_REPAIR_MS, 60000),
    pushRetryMs: int(process.env.RADARX_PUSH_RETRY_MS, 15000),
    maxSeriesLength: int(process.env.RADARX_MAX_SERIES_LENGTH, 300),
    maxStaleTriggerMs: int(process.env.RADARX_MAX_STALE_TRIGGER_MS, 30 * 60 * 1000),
    minDataQuality: int(process.env.RADARX_MIN_DATA_QUALITY, 70),
    minLiquidityQuality: int(process.env.RADARX_MIN_LIQUIDITY_QUALITY, 60)
  },
  moveRadar: {
    quote: 'USDT',
    thresholdPct: float(process.env.RADARX_MOVE_THRESHOLD_PCT, 1),
    fastRealertDeltaPct: float(process.env.RADARX_MOVE_FAST_REALERT_DELTA_PCT, 0.8),
    pollMs: int(process.env.RADARX_MOVE_POLL_MS, 5000),
    reconcileMs: int(process.env.RADARX_MOVE_RECONCILE_MS, 15000),
    cooldownMs: int(process.env.RADARX_MOVE_ALERT_COOLDOWN_MS, 30 * 60 * 1000),
    maxDeepPerCycle: int(process.env.RADARX_MOVE_MAX_DEEP, 3),
    minQuoteVolume24h: int(process.env.RADARX_MOVE_MIN_QUOTE_VOLUME_24H, 750000),
    minDataQuality: int(process.env.RADARX_MIN_DATA_QUALITY, 70),
    minLiquidityQuality: int(process.env.RADARX_MIN_LIQUIDITY_QUALITY, 60),
    deepKlines: int(process.env.RADARX_MOVE_DEEP_KLINES, 220),
    deepConcurrency: int(process.env.RADARX_MOVE_DEEP_CONCURRENCY, 4),
    earlyMax24hMovePct: float(process.env.RADARX_MOVE_EARLY_MAX_24H_PCT, 1.25),
    earlyMin24hMovePct: float(process.env.RADARX_MOVE_EARLY_MIN_24H_PCT, -8),
    earlyWakeTriggerPct: float(process.env.RADARX_MOVE_EARLY_WAKE_TRIGGER_PCT, 0.45),
    earlyWakeDeltaPct: float(process.env.RADARX_MOVE_EARLY_WAKE_DELTA_PCT, 0.25),
    earlyWakeMax24hMovePct: float(process.env.RADARX_MOVE_EARLY_WAKE_MAX_24H_PCT, 0.90),
    earlyWakeMin24hMovePct: float(process.env.RADARX_MOVE_EARLY_WAKE_MIN_24H_PCT, -2),
    earlyWakeScanCooldownMs: int(process.env.RADARX_MOVE_EARLY_WAKE_SCAN_COOLDOWN_MS, 90000),
    earlyWakeAlertCooldownMs: int(process.env.RADARX_MOVE_EARLY_WAKE_ALERT_COOLDOWN_MS, 600000),
    earlyWakeMinScore: int(process.env.RADARX_MOVE_EARLY_WAKE_MIN_SCORE, 68),
    earlyWakeMinLeaders: int(process.env.RADARX_MOVE_EARLY_WAKE_MIN_LEADERS, 3),
    fastInterval: process.env.RADARX_MOVE_FAST_INTERVAL ?? '5m',
    fastKlines: int(process.env.RADARX_MOVE_FAST_KLINES, 96),
    earlyScanCooldownMs: int(process.env.RADARX_MOVE_EARLY_SCAN_COOLDOWN_MS, 120000),
    maxEarlyDiscovery: int(process.env.RADARX_MOVE_MAX_EARLY_DISCOVERY, 36),
    earlyMinPreMoveScore: int(process.env.RADARX_MOVE_EARLY_MIN_PREMOVE, 78),
    earlyMinExpansionScore: int(process.env.RADARX_MOVE_EARLY_MIN_EXPANSION, 78),
    earlyMinStrategyScore: int(process.env.RADARX_MOVE_EARLY_MIN_STRATEGY, 72),
    earlyMinAcceptedStrategies: int(process.env.RADARX_MOVE_EARLY_MIN_ACCEPTED, 2),
    earlyMinConfirmations: int(process.env.RADARX_MOVE_EARLY_MIN_CONFIRMATIONS, 6),
    websocket: {
      // RadarX consumes public Spot market data, not user-data streams.
      // Binance documents data-stream.binance.vision for public market-data streams.
      urls: resolvePublicSpotWsUrls(),
      initialBackoffMs: int(process.env.RADARX_WS_BACKOFF_MS, 1000),
      maxBackoffMs: int(process.env.RADARX_WS_MAX_BACKOFF_MS, 60000),
      jitterRatio: float(process.env.RADARX_WS_JITTER, 0.2),
      heartbeatTimeoutMs: int(process.env.RADARX_WS_HEARTBEAT_TIMEOUT_MS, 30000),
      maxConnectionMs: int(process.env.RADARX_WS_MAX_CONNECTION_MS, 23 * 60 * 60 * 1000)
    }
  },
  strongMoveRadar: {
    quote: 'USDT',
    pollMs: int(process.env.RADARX_STRONG_MOVE_POLL_MS, 15000),
    universeRefreshMs: int(process.env.RADARX_STRONG_MOVE_UNIVERSE_REFRESH_MS, 30 * 60 * 1000),
    minQuoteVolume24h: int(process.env.RADARX_STRONG_MOVE_MIN_QUOTE_VOLUME_24H, 1000000),
    rotationBatchSize: int(process.env.RADARX_STRONG_MOVE_ROTATION_BATCH, 7),
    topMoverCount: int(process.env.RADARX_STRONG_MOVE_TOP_MOVERS, 6),
    alertCooldownMs: int(process.env.RADARX_STRONG_MOVE_ALERT_COOLDOWN_MS, 5 * 60 * 1000),
    minScore: int(process.env.RADARX_STRONG_MOVE_MIN_SCORE, 76)
  },
  marketRadar: {
    quote: 'USDT',
    scanLimit: 6,
    maxScanLimit: 12,
    returnLimit: 6,
    deepConcurrency: 6,
    deepKlines: 160,
    minQuoteVolume24h: int(process.env.RADARX_MARKET_RADAR_MIN_QUOTE_VOLUME_24H, 750000),
    minDataQuality: int(process.env.RADARX_MIN_DATA_QUALITY, 70),
    minLiquidityQuality: int(process.env.RADARX_MIN_LIQUIDITY_QUALITY, 60),
    maxTriggerAgeMs: 30 * 60 * 1000,
    retryAttempts: 1,
    // Defer the first deep cycle until the 12-radar and analyst startup burst
    // settles on the 0.5-CPU DHDTech tier. Default to six pairs per 45s cycle
    // so three bounded waves fit the hosted deadline; the durable rotation cursor
    // and ticker-activity priority lane preserve wider-market coverage. Operators
    // may raise the limit to eight only after live latency measurements pass.
    preMoveCycleScanLimit: boundedInt(process.env.RADARX_PREMOVE_DEEP_SCAN_LIMIT, 6, 6, 8),
    // Wait for the 12-radar and 20-analyst startup burst before starting the
    // first deep Pre-Move cycle on the 0.5-CPU hosted tier.
    preMoveBackgroundInitialDelayMs: int(process.env.RADARX_PREMOVE_BACKGROUND_INITIAL_DELAY_MS, 120000),
    // Pre-Move background surveillance continues when no Android page is open.
    preMoveBackgroundIntervalMs: int(process.env.RADARX_PREMOVE_BACKGROUND_INTERVAL_MS, 45000),
    // Absolute market-data deadline prevents a stalled live scan from holding the worker open.
    preMoveScanTimeoutMs: int(process.env.RADARX_PREMOVE_SCAN_TIMEOUT_MS, 45000)
  },
  symbolDeepScan: {
    quote: 'USDT',
    klineLimit: int(process.env.RADARX_SYMBOL_DEEP_KLINES, 240)
  },
  rotationRadar: {
    quote: 'USDT',
    pollMs: int(process.env.RADARX_ROTATION_RADAR_POLL_MS, 20000),
    universeRefreshMs: int(process.env.RADARX_ROTATION_RADAR_UNIVERSE_REFRESH_MS, 5 * 60 * 1000),
    minQuoteVolume24h: int(process.env.RADARX_ROTATION_RADAR_MIN_QUOTE_VOLUME_24H, 750000),
    rotationBatchSize: int(process.env.RADARX_ROTATION_RADAR_BATCH, 12),
    topLaggers: int(process.env.RADARX_ROTATION_RADAR_TOP_LAGGERS, 3),
    maxAbs24hMovePct: float(process.env.RADARX_ROTATION_RADAR_MAX_24H_MOVE_PCT, 8),
    alertCooldownMs: int(process.env.RADARX_ROTATION_RADAR_ALERT_COOLDOWN_MS, 10 * 60 * 1000),
    minScore: int(process.env.RADARX_ROTATION_RADAR_MIN_SCORE, 78),
    minConfirmations: int(process.env.RADARX_ROTATION_RADAR_MIN_CONFIRMATIONS, 4)
  },
  alMuqawimRadar: {
    quote: 'USDT',
    pollMs: int(process.env.RADARX_ALMUQAWIM_POLL_MS, 60000),
    universeRefreshMs: int(process.env.RADARX_ALMUQAWIM_UNIVERSE_REFRESH_MS, 5 * 60 * 1000),
    minQuoteVolume24h: int(process.env.RADARX_ALMUQAWIM_MIN_QUOTE_VOLUME_24H, 750000),
    batchSize: int(process.env.RADARX_ALMUQAWIM_BATCH_SIZE, 5),
    alertCooldownMs: int(process.env.RADARX_ALMUQAWIM_ALERT_COOLDOWN_MS, 20 * 60 * 1000),
    minScore: int(process.env.RADARX_ALMUQAWIM_MIN_SCORE, 82),
    maPeriod: int(process.env.RADARX_ALMUQAWIM_MA_PERIOD, 50)
  },
  radarControl: {
    autostart: resolveRadarAutostart(process.env)
  },
  liquidityAbsorptionRadar: {
    quote: 'USDT',
    pollMs: int(process.env.RADARX_LIQUIDITY_ABSORPTION_POLL_MS, 45000),
    universeRefreshMs: int(process.env.RADARX_LIQUIDITY_ABSORPTION_UNIVERSE_REFRESH_MS, 5 * 60 * 1000),
    minQuoteVolume24h: int(process.env.RADARX_LIQUIDITY_ABSORPTION_MIN_QUOTE_VOLUME_24H, 1500000),
    rotationBatchSize: int(process.env.RADARX_LIQUIDITY_ABSORPTION_BATCH, 4),
    topLiquidityCount: int(process.env.RADARX_LIQUIDITY_ABSORPTION_TOP, 3),
    alertCooldownMs: int(process.env.RADARX_LIQUIDITY_ABSORPTION_ALERT_COOLDOWN_MS, 20 * 60 * 1000),
    minScore: int(process.env.RADARX_LIQUIDITY_ABSORPTION_MIN_SCORE, 83),
    minConfirmations: int(process.env.RADARX_LIQUIDITY_ABSORPTION_MIN_CONFIRMATIONS, 6)
  },
  kahirRadar: {
    quote: 'USDT',
    pollMs: int(process.env.RADARX_KAHIR_POLL_MS, 30000),
    universeRefreshMs: int(process.env.RADARX_KAHIR_UNIVERSE_REFRESH_MS, 5 * 60 * 1000),
    minQuoteVolume24h: int(process.env.RADARX_KAHIR_MIN_QUOTE_VOLUME_24H, 750000),
    baselineHistory: int(process.env.RADARX_KAHIR_BASELINE_HISTORY, 8),
    deepCandidates: int(process.env.RADARX_KAHIR_DEEP_CANDIDATES, 14),
    deepConcurrency: int(process.env.RADARX_KAHIR_DEEP_CONCURRENCY, 4),
    deepOneMinuteKlines: int(process.env.RADARX_KAHIR_1M_KLINES, 150),
    deepFiveMinuteKlines: int(process.env.RADARX_KAHIR_5M_KLINES, 100),
    alertCooldownMs: int(process.env.RADARX_KAHIR_ALERT_COOLDOWN_MS, 20 * 60 * 1000),
    minScore: int(process.env.RADARX_KAHIR_MIN_SCORE, 84),
    minOneMinuteZ: float(process.env.RADARX_KAHIR_MIN_1M_Z, 1.8),
    minFiveMinuteZ: float(process.env.RADARX_KAHIR_MIN_5M_Z, 1.6),
    minVolumeRatio: float(process.env.RADARX_KAHIR_MIN_VOLUME_RATIO, 1.35),
    minEfficiency: float(process.env.RADARX_KAHIR_MIN_EFFICIENCY, 0.52),
    minRelativeAccelerationBps: float(process.env.RADARX_KAHIR_MIN_RELATIVE_ACCEL_BPS, 1.5),
    maxAbs24hMovePct: float(process.env.RADARX_KAHIR_MAX_24H_MOVE_PCT, 6)
  },
  doomsdayRadar: {
    quote: 'USDT',
    pollMs: int(process.env.RADARX_DOOMSDAY_POLL_MS, 15000),
    universeRefreshMs: int(process.env.RADARX_DOOMSDAY_UNIVERSE_REFRESH_MS, 5 * 60 * 1000),
    minQuoteVolume24h: int(process.env.RADARX_DOOMSDAY_MIN_QUOTE_VOLUME_24H, 750000),
    deepCandidates: int(process.env.RADARX_DOOMSDAY_DEEP_CANDIDATES, 10),
    deepConcurrency: int(process.env.RADARX_DOOMSDAY_DEEP_CONCURRENCY, 4),
    oneMinuteKlines: int(process.env.RADARX_DOOMSDAY_1M_KLINES, 120),
    fiveMinuteKlines: int(process.env.RADARX_DOOMSDAY_5M_KLINES, 80),
    alertCooldownMs: int(process.env.RADARX_DOOMSDAY_ALERT_COOLDOWN_MS, 8 * 60 * 1000),
    minEarlyScore: int(process.env.RADARX_DOOMSDAY_MIN_EARLY_SCORE, 78),
    minIgnitionScore: int(process.env.RADARX_DOOMSDAY_MIN_IGNITION_SCORE, 82),
    minPowerScore: int(process.env.RADARX_DOOMSDAY_MIN_POWER_SCORE, 90),
    minVolumeRatio: float(process.env.RADARX_DOOMSDAY_MIN_VOLUME_RATIO, 1.35),
    minTradeRatio: float(process.env.RADARX_DOOMSDAY_MIN_TRADE_RATIO, 1.25),
    minTakerRatio: float(process.env.RADARX_DOOMSDAY_MIN_TAKER_RATIO, 0.515),
    max24hMovePct: float(process.env.RADARX_DOOMSDAY_MAX_24H_MOVE_PCT, 18),
    retryAttempts: int(process.env.RADARX_DOOMSDAY_RETRY_ATTEMPTS, 1),
    watchlist: ['FETUSDT','SCRUSDT','CHIPUSDT','ORCAUSDT','TSTUSDT','GTCUSDT']
  },
  doomsdayRadar: {
    quote: 'USDT',
    pollMs: int(process.env.RADARX_DOOMSDAY_POLL_MS, 15000),
    universeRefreshMs: int(process.env.RADARX_DOOMSDAY_UNIVERSE_REFRESH_MS, 5 * 60 * 1000),
    minQuoteVolume24h: int(process.env.RADARX_DOOMSDAY_MIN_QUOTE_VOLUME_24H, 750000),
    deepCandidates: int(process.env.RADARX_DOOMSDAY_DEEP_CANDIDATES, 10),
    deepConcurrency: int(process.env.RADARX_DOOMSDAY_DEEP_CONCURRENCY, 4),
    oneMinuteKlines: int(process.env.RADARX_DOOMSDAY_1M_KLINES, 120),
    fiveMinuteKlines: int(process.env.RADARX_DOOMSDAY_5M_KLINES, 80),
    alertCooldownMs: int(process.env.RADARX_DOOMSDAY_ALERT_COOLDOWN_MS, 8 * 60 * 1000),
    minEarlyScore: int(process.env.RADARX_DOOMSDAY_MIN_EARLY_SCORE, 78),
    minIgnitionScore: int(process.env.RADARX_DOOMSDAY_MIN_IGNITION_SCORE, 82),
    minPowerScore: int(process.env.RADARX_DOOMSDAY_MIN_POWER_SCORE, 90),
    minVolumeRatio: float(process.env.RADARX_DOOMSDAY_MIN_VOLUME_RATIO, 1.35),
    minTradeRatio: float(process.env.RADARX_DOOMSDAY_MIN_TRADE_RATIO, 1.25),
    minTakerRatio: float(process.env.RADARX_DOOMSDAY_MIN_TAKER_RATIO, 0.515),
    max24hMovePct: float(process.env.RADARX_DOOMSDAY_MAX_24H_MOVE_PCT, 18),
    retryAttempts: int(process.env.RADARX_DOOMSDAY_RETRY_ATTEMPTS, 1),
    watchlist: ['FETUSDT','SCRUSDT','CHIPUSDT','ORCAUSDT','TSTUSDT','GTCUSDT']
  },
  multiAnalyst: {
    quote: 'USDT',
    // Keep broad 32–48 symbol discovery rotating, but bound expensive deep analysis per cycle.
    // Every selected row still passes all 19 specialists plus the final analyst; the smaller
    // deep batch avoids starving the other RadarX workers on the 512 MB DHDTech container.
    discoveryPool: boundedInt(process.env.RADARX_MULTI_ANALYST_DISCOVERY_POOL, 32, 32, 48),
    // Every selected pair still runs all 19 specialists plus the final analyst.
    // Two sequential deep scans protect the 512 MB DHDTech worker and leave REST
    // capacity for the twelve radars and independent Pre-Move monitor.
    deepScanPool: boundedInt(process.env.RADARX_MULTI_ANALYST_DEEP_SCAN_POOL, 2, 2, 2),
    returnLimit: int(process.env.RADARX_MULTI_ANALYST_RETURN_LIMIT, 10),
    deepConcurrency: boundedInt(process.env.RADARX_MULTI_ANALYST_DEEP_CONCURRENCY, 1, 1, 1),
    deepKlines: boundedInt(process.env.RADARX_MULTI_ANALYST_DEEP_KLINES, 120, 120, 120),
    // The full 19-specialist + final review reads three closed-candle timeframes.
    // Allow the measured DHDTech/Spot shared-REST cycle up to the bounded 180s ceiling.
    scanTimeoutMs: boundedInt(process.env.RADARX_MULTI_ANALYST_SCAN_TIMEOUT_MS, 180000, 90000, 180000),
    minQuoteVolume24h: int(process.env.RADARX_MULTI_ANALYST_MIN_QUOTE_VOLUME_24H, 300000),
    universeRefreshMs: int(process.env.RADARX_MULTI_ANALYST_UNIVERSE_REFRESH_MS, 30 * 60 * 1000),
    minDataQuality: int(process.env.RADARX_MIN_DATA_QUALITY, 70),
    minLiquidityQuality: int(process.env.RADARX_MIN_LIQUIDITY_QUALITY, 60),
    ttlMs: int(process.env.RADARX_MULTI_ANALYST_TTL_MS, 45000),
    continuousIntervalMs: int(process.env.RADARX_MULTI_ANALYST_CONTINUOUS_INTERVAL_MS, 60000),
    continuousWarmupMs: int(process.env.RADARX_MULTI_ANALYST_CONTINUOUS_WARMUP_MS, 8000),
    radarReviewMaxQueue: int(process.env.RADARX_MULTI_ANALYST_RADAR_REVIEW_MAX_QUEUE, 200),
    radarReviewSlotsPerCycle: int(process.env.RADARX_MULTI_ANALYST_RADAR_REVIEW_SLOTS_PER_CYCLE, 4),
    radarReviewQueueTtlMs: int(process.env.RADARX_MULTI_ANALYST_RADAR_REVIEW_QUEUE_TTL_MS, 300000),
    radarReviewRetryCooldownMs: int(process.env.RADARX_MULTI_ANALYST_RADAR_REVIEW_RETRY_COOLDOWN_MS, 60000),
    radarReviewAssessmentTtlMs: int(process.env.RADARX_MULTI_ANALYST_RADAR_REVIEW_ASSESSMENT_TTL_MS, 180000)
  },
  professorRadar: {
    quote: 'USDT',
    pollMs: int(process.env.RADARX_PROFESSOR_POLL_MS, 120000),
    universeRefreshMs: int(process.env.RADARX_PROFESSOR_UNIVERSE_REFRESH_MS, 15 * 60 * 1000),
    liveSearchLimit: int(process.env.RADARX_PROFESSOR_LIVE_SEARCH_LIMIT, 8),
    transcriptStreams: int(process.env.RADARX_PROFESSOR_TRANSCRIPT_STREAMS, 2),
    newsLimit: int(process.env.RADARX_PROFESSOR_NEWS_LIMIT, 35),
    deepCandidates: int(process.env.RADARX_PROFESSOR_DEEP_CANDIDATES, 5),
    deepConcurrency: int(process.env.RADARX_PROFESSOR_DEEP_CONCURRENCY, 2),
    alertCooldownMs: int(process.env.RADARX_PROFESSOR_ALERT_COOLDOWN_MS, 30 * 60 * 1000),
    minEntryScore: int(process.env.RADARX_PROFESSOR_MIN_ENTRY_SCORE, 78),
    minWatchScore: int(process.env.RADARX_PROFESSOR_MIN_WATCH_SCORE, 66),
    webTimeoutMs: int(process.env.RADARX_PROFESSOR_WEB_TIMEOUT_MS, 7000),
    transcriptTimeoutMs: int(process.env.RADARX_PROFESSOR_TRANSCRIPT_TIMEOUT_MS, 6000)
  },
  earlyExpansionRadar: {
    quote: 'USDT',
    pollMs: int(process.env.RADARX_EARLY_EXPANSION_POLL_MS, 20000),
    universeRefreshMs: int(process.env.RADARX_EARLY_EXPANSION_UNIVERSE_REFRESH_MS, 15 * 60 * 1000),
    minQuoteVolume24h: int(process.env.RADARX_EARLY_EXPANSION_MIN_QUOTE_VOLUME_24H, 750000),
    minLiquidityQuality: int(process.env.RADARX_EARLY_EXPANSION_MIN_LIQUIDITY_QUALITY, 58),
    maxSpreadBps: int(process.env.RADARX_EARLY_EXPANSION_MAX_SPREAD_BPS, 22),
    minDataQuality: int(process.env.RADARX_EARLY_EXPANSION_MIN_DATA_QUALITY, 70),
    microScanCandidates: int(process.env.RADARX_EARLY_EXPANSION_MICRO_SCAN_CANDIDATES, 18),
    exceptionalRotationBypassSlots: 5,
    rotationReserve: int(process.env.RADARX_EARLY_EXPANSION_ROTATION_RESERVE, 5),
    // Match the 18-symbol Micro batch for a complete first Deep pass; the runtime
    // adaptive controller reduces the next batch after an over-budget cycle.
    deepCandidates: Math.max(18, int(process.env.RADARX_EARLY_EXPANSION_DEEP_CANDIDATES, 18)),
    quietReserve: int(process.env.RADARX_EARLY_EXPANSION_QUIET_RESERVE, 4),
    microConcurrency: int(process.env.RADARX_EARLY_EXPANSION_MICRO_CONCURRENCY, 6),
    deepConcurrency: int(process.env.RADARX_EARLY_EXPANSION_DEEP_CONCURRENCY, 4),
    oneMinuteKlines: int(process.env.RADARX_EARLY_EXPANSION_1M_KLINES, 120),
    fiveMinuteKlines: int(process.env.RADARX_EARLY_EXPANSION_5M_KLINES, 60),
    fifteenMinuteKlines: int(process.env.RADARX_EARLY_EXPANSION_15M_KLINES, 160),
    oneHourKlines: int(process.env.RADARX_EARLY_EXPANSION_1H_KLINES, 260),
    fourHourKlines: int(process.env.RADARX_EARLY_EXPANSION_4H_KLINES, 220),
    maxEarly24hMovePct: float(process.env.RADARX_EARLY_EXPANSION_MAX_EARLY_24H_PCT, 12),
    hardExtended24hMovePct: float(process.env.RADARX_EARLY_EXPANSION_HARD_EXTENDED_24H_PCT, 18),
    hardExtended1hMovePct: float(process.env.RADARX_EARLY_EXPANSION_HARD_EXTENDED_1H_PCT, 8),
    hardExtended15mMovePct: float(process.env.RADARX_EARLY_EXPANSION_HARD_EXTENDED_15M_PCT, 6),
    minAlertScore: int(process.env.RADARX_EARLY_EXPANSION_MIN_ALERT_SCORE, 82),
    preExpansionScore: int(process.env.RADARX_EARLY_EXPANSION_PRE_SCORE, 70),
    breakoutDevelopingScore: int(process.env.RADARX_EARLY_EXPANSION_BREAKOUT_SCORE, 80),
    watchEarlyScore: int(process.env.RADARX_EARLY_EXPANSION_WATCH_SCORE, 58),
    minMicroFingerprintScore: int(process.env.RADARX_EARLY_EXPANSION_MIN_MICRO_SCORE, 68),
    minMicroConfirmations: int(process.env.RADARX_EARLY_EXPANSION_MIN_MICRO_CONFIRMATIONS, 4),
    alertCooldownMs: int(process.env.RADARX_EARLY_EXPANSION_ALERT_COOLDOWN_MS, 10 * 60 * 1000),
    minRealertScoreDelta: int(process.env.RADARX_EARLY_EXPANSION_REALERT_DELTA, 5),
    retryAttempts: int(process.env.RADARX_EARLY_EXPANSION_RETRY_ATTEMPTS, 1),
    retryBaseMs: int(process.env.RADARX_EARLY_EXPANSION_RETRY_BASE_MS, 150),
    maxBackoffMs: int(process.env.RADARX_EARLY_EXPANSION_MAX_BACKOFF_MS, 1500)
  },
  whaleAccumulationRadar: {
    quote: 'USDT',
    pollMs: int(process.env.RADARX_WHALE_ACCUMULATION_POLL_MS, 60000),
    universeRefreshMs: int(process.env.RADARX_WHALE_ACCUMULATION_UNIVERSE_REFRESH_MS, 10 * 60 * 1000),
    minQuoteVolume24h: int(process.env.RADARX_WHALE_ACCUMULATION_MIN_QUOTE_VOLUME_24H, 1500000),
    topAnchors: int(process.env.RADARX_WHALE_ACCUMULATION_TOP_ANCHORS, 6),
    rotationBatchSize: int(process.env.RADARX_WHALE_ACCUMULATION_ROTATION_BATCH, 6),
    deepConcurrency: int(process.env.RADARX_WHALE_ACCUMULATION_DEEP_CONCURRENCY, 4),
    minWhaleNotional: int(process.env.RADARX_WHALE_ACCUMULATION_MIN_NOTIONAL, 25000),
    volumeDivisor: int(process.env.RADARX_WHALE_ACCUMULATION_VOLUME_DIVISOR, 10000),
    minLargeBuyRatio: float(process.env.RADARX_WHALE_ACCUMULATION_BUY_RATIO, 0.60),
    minLargeNotionalImbalance: float(process.env.RADARX_WHALE_ACCUMULATION_NOTIONAL_IMBALANCE, 0.12),
    minRepeatBuyScore: int(process.env.RADARX_WHALE_ACCUMULATION_REPEAT_SCORE, 67),
    minBurstScore: int(process.env.RADARX_WHALE_ACCUMULATION_BURST_SCORE, 58),
    minVolumeRatio: float(process.env.RADARX_WHALE_ACCUMULATION_VOLUME_RATIO, 1.15),
    minTakerBuyRatio: float(process.env.RADARX_WHALE_ACCUMULATION_TAKER_RATIO, 0.515),
    minAbsorptionScore: int(process.env.RADARX_WHALE_ACCUMULATION_ABSORPTION_SCORE, 67),
    minNearImbalance: float(process.env.RADARX_WHALE_ACCUMULATION_NEAR_IMBALANCE, 0.08),
    minMidImbalance: float(process.env.RADARX_WHALE_ACCUMULATION_MID_IMBALANCE, 0.05),
    minSupportScore: int(process.env.RADARX_WHALE_ACCUMULATION_SUPPORT_SCORE, 65),
    maxSpreadBps: int(process.env.RADARX_WHALE_ACCUMULATION_MAX_SPREAD_BPS, 15),
    minScore: int(process.env.RADARX_WHALE_ACCUMULATION_MIN_SCORE, 84),
    minConfirmations: int(process.env.RADARX_WHALE_ACCUMULATION_MIN_CONFIRMATIONS, 8),
    maxExtended24hPct: int(process.env.RADARX_WHALE_ACCUMULATION_MAX_EXTENDED_24H_PCT, 8),
    alertCooldownMs: int(process.env.RADARX_WHALE_ACCUMULATION_ALERT_COOLDOWN_MS, 12 * 60 * 1000)
  },
  coinHunterRadar: {
    quote: 'USDT',
    pollMs: int(process.env.RADARX_COIN_HUNTER_POLL_MS, 60000),
    universeRefreshMs: int(process.env.RADARX_COIN_HUNTER_UNIVERSE_REFRESH_MS, 10 * 60 * 1000),
    minQuoteVolume24h: int(process.env.RADARX_COIN_HUNTER_MIN_QUOTE_VOLUME_24H, 750000),
    leaderCount: int(process.env.RADARX_COIN_HUNTER_LEADER_COUNT, 8),
    leaderConcurrency: int(process.env.RADARX_COIN_HUNTER_LEADER_CONCURRENCY, 8),
    candidatePool: int(process.env.RADARX_COIN_HUNTER_CANDIDATE_POOL, 24),
    deepCount: int(process.env.RADARX_COIN_HUNTER_DEEP_COUNT, 16),
    deepConcurrency: int(process.env.RADARX_COIN_HUNTER_DEEP_CONCURRENCY, 4),
    minLeaderMovePct: float(process.env.RADARX_COIN_HUNTER_MIN_LEADER_MOVE_PCT, 6),
    maxCandidateMovePct: float(process.env.RADARX_COIN_HUNTER_MAX_CANDIDATE_MOVE_PCT, 8),
    minCandidateMovePct: float(process.env.RADARX_COIN_HUNTER_MIN_CANDIDATE_MOVE_PCT, -3),
    alertCooldownMs: int(process.env.RADARX_COIN_HUNTER_ALERT_COOLDOWN_MS, 8 * 60 * 1000),
    minHunterScore: int(process.env.RADARX_COIN_HUNTER_MIN_SCORE, 86),
    maxHunter24hMovePct: float(process.env.RADARX_COIN_HUNTER_MAX_24H_MOVE_PCT, 8)
  },
  falconEyeRadar: {
    quote: 'USDT',
    pollMs: int(process.env.RADARX_FALCON_EYE_POLL_MS, 30000),
    universeRefreshMs: int(process.env.RADARX_FALCON_EYE_UNIVERSE_REFRESH_MS, 5 * 60 * 1000),
    minQuoteVolume24h: int(process.env.RADARX_FALCON_EYE_MIN_QUOTE_VOLUME_24H, 750000),
    fastMinQuoteVolume24h: int(process.env.RADARX_FALCON_EYE_FAST_MIN_QUOTE_VOLUME_24H, 750000),
    scanBatchSize: int(process.env.RADARX_FALCON_EYE_SCAN_BATCH, 8),
    pulseTopCandidates: int(process.env.RADARX_FALCON_EYE_PULSE_TOP, 4),
    quietCandidates: int(process.env.RADARX_FALCON_EYE_QUIET_CANDIDATES, 2),
    patrolBatchSize: int(process.env.RADARX_FALCON_EYE_PATROL_BATCH, 2),
    deepConcurrency: int(process.env.RADARX_FALCON_EYE_DEEP_CONCURRENCY, 3),
    topCandidates: int(process.env.RADARX_FALCON_EYE_TOP_CANDIDATES, 8),
    alertCooldownMs: int(process.env.RADARX_FALCON_EYE_ALERT_COOLDOWN_MS, 45 * 60 * 1000),
    maxAlertsPerHour: int(process.env.RADARX_FALCON_EYE_MAX_ALERTS_PER_HOUR, 5),
    minScore: int(process.env.RADARX_FALCON_EYE_MIN_SCORE, 78)
  },
  paper: {
    feeRate: float(process.env.RADARX_PAPER_FEE_RATE, 0.001),
    slippageBps: float(process.env.RADARX_PAPER_SLIPPAGE_BPS, 5),
    paperTrading: true,
    realOrderExecution: false
  },
  push: {
    provider: resolvePushProvider(process.env),
    vapidSubject: process.env.VAPID_SUBJECT ?? '',
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY ?? '',
    vapidPrivateKey: process.env.VAPID_PRIVATE_KEY ?? '',
    fcmProjectId: process.env.FCM_PROJECT_ID ?? '',
    fcmServiceAccountJson: process.env.FCM_SERVICE_ACCOUNT_JSON ?? ''
  },
  auth: {
    secret: process.env.RADARX_AUTH_SECRET ?? '',
    ttlSec: int(process.env.RADARX_AUTH_TOKEN_TTL_SEC, 86400),
    allowedOrigins: list(process.env.RADARX_ALLOWED_ORIGINS, ['https://appassets.androidplatform.net'])
  },
  staging: {
    testPushEnabled: String(process.env.RADARX_STAGING_TEST_PUSH_ENABLED ?? 'false').toLowerCase() === 'true'
  },
  api: {
    maxBodyBytes: int(process.env.RADARX_MAX_BODY_BYTES, 64 * 1024),
    rateLimitPerMinute: int(process.env.RADARX_API_RATE_LIMIT_PER_MINUTE, 300)
  }
});
