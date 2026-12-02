import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApiServer} from '../http/api.mjs';
import {DurableStore} from '../core/store.mjs';
import {createSessionToken} from '../core/auth.mjs';
import {NoopPushProvider} from '../push/index.mjs';
import {pushSubscription} from './fixtures.mjs';
import {emptyRadarSignalOutcomeState} from '../core/radar-signal-outcomes.mjs';
import {SCAN_JOURNEY_SCHEMA} from '../core/scan-journey-ledger.mjs';

test('Pre-Move background worker fails explicitly when its market-data scanner is not wired',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-pre-move-worker-status-')),store=await new DurableStore({dir}).init();
  const config={auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider(),storageInfo:{persistent:true,directory:'/data/.radarx-data',mount_path:'/data',filesystem:'ext4',source:'AUTO_DETECTED_MOUNT',detected_mounts:['/data','/etc/hosts']}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    assert.equal(typeof server.startPreMoveWatchWorker,'function');
    const started=server.startPreMoveWatchWorker({initialDelayMs:0});
    assert.equal(started.status,'UNAVAILABLE');assert.equal(started.scanner_ready,false);
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/pre-move-radar-status');
    assert.equal(response.status,200);
    const status=await response.json();
    assert.equal(status.status,'UNAVAILABLE');assert.equal(status.scanner_ready,false);
    assert.equal(status.worker.enabled,false);assert.equal(status.paper_trading,true);
    assert.equal(status.real_order_execution,false);
    assert.equal(status.notification_transport.provider,'none');
    assert.equal(status.notification_transport.enabled,false);
    assert.equal(status.notification_transport.fcm_devices,0);
    assert.equal(status.notification_transport.physical_device_delivery_verified,false);
    assert.equal(Object.hasOwn(status.notification_transport,'fcm_token'),false);
    const deploymentResponse=await fetch('http://127.0.0.1:'+server.address().port+'/api/deployment-info');
    assert.equal(deploymentResponse.status,200);
    const deployment=await deploymentResponse.json();
    assert.equal(deployment.push.provider,'none');
    assert.equal(deployment.push.enabled,false);
    assert.equal(deployment.push.active_subscriptions,0);
    assert.equal(deployment.push.fcm_devices,0);
    assert.equal(Object.hasOwn(deployment.push,'fcm_token'),false);
    assert.deepEqual(deployment.storage,{persistent:true,directory:'/data/.radarx-data',mount_path:'/data',filesystem:'ext4',source:'AUTO_DETECTED_MOUNT',detected_mounts:['/data','/etc/hosts']});
  }finally{
    server.stopPreMoveWatchWorker?.();await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});

test('Pre-Move startup delay is independent from the recurring scan interval',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-pre-move-worker-start-delay-')),store=await new DurableStore({dir}).init();
  const marketRest={
    request:async path=>({data:path==='/api/v3/exchangeInfo'?{symbols:[]} : [],source:'TEST_FIXTURE'}),
    klines:async()=>({candles:[],source:'TEST_FIXTURE'}),
    depth:async()=>({bids:[],asks:[],source:'TEST_FIXTURE'})
  };
  const config={
    auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},
    api:{maxBodyBytes:65536,rateLimitPerMinute:100},
    marketRadar:{minQuoteVolume24h:750000,preMoveBackgroundIntervalMs:60000,
      preMoveBackgroundInitialDelayMs:120000}
  };
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const previousDeploymentMarker=process.env.RADARX_BUILD_DEPLOYMENT_MARKER;
  process.env.RADARX_BUILD_DEPLOYMENT_MARKER='BUILD224_DHDTECH_IMAGE_ATTESTATION_V3_20261201';
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider(),marketRadarRest:marketRest,
    buildInfo:{commit:'TEST_FIXTURE_COMMIT_224',branch:'build224-multi-analyst-20261007'}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const started=server.startPreMoveWatchWorker();
    assert.equal(started.status,'STARTING');
    assert.equal(started.worker.enabled,true);
    assert.equal(started.worker.interval_ms,60000);
    assert.equal(started.worker.initial_delay_ms,120000,
      'the first worker scan must wait through the 12-radar and analyst startup burst');
    assert.equal(started.worker.scan_attempts,0,
      'the initial timer must not be replaced by an early recurring interval tick');
    assert.equal(started.worker.successful_scans,0);
    assert.deepEqual(started.scanner_contract.ticker_activity_watch_contract,{
      version:'TICKER_ACTIVITY_MONITOR_V2',scanner_activity_score_floor:12,
      watch_activity_score_floor:10,volume_acceleration_floor:1.35,
      trade_acceleration_floor:1.30,min_score:62,min_structure_score:45,
      min_independent_flow_checks:2,max_activity_age_ms:240000,
      max_baseline_age_ms:300000,entry_eligible:false
    });
    const deploymentResponse=await fetch('http://127.0.0.1:'+server.address().port+'/api/deployment-info');
    assert.equal(deploymentResponse.status,200);
    const deployment=await deploymentResponse.json();
    assert.deepEqual(deployment.pre_move_scanner_contract.ticker_activity_watch_contract,
      started.scanner_contract.ticker_activity_watch_contract,
      'deployment-info must expose the exact watch-tier code version so stale containers cannot pass live acceptance');
    assert.deepEqual(deployment.build_identity,{commit:'TEST_FIXTURE_COMMIT_224',branch:'build224-multi-analyst-20261007',
      deployment_marker:'BUILD224_DHDTECH_IMAGE_ATTESTATION_V3_20261201'},
      'deployment-info must expose the exact source revision and the image marker baked into the container');
  }finally{
    if(previousDeploymentMarker===undefined)delete process.env.RADARX_BUILD_DEPLOYMENT_MARKER;
    else process.env.RADARX_BUILD_DEPLOYMENT_MARKER=previousDeploymentMarker;
    server.stopPreMoveWatchWorker?.();await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});

test('Pre-Move retry cooldown is a skipped attempt and does not overwrite the last real scan result',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-pre-move-worker-cooldown-')),store=await new DurableStore({dir}).init();
  const marketRest={
    request:async path=>{
      if(String(path).includes('/api/v3/exchangeInfo'))return{data:{symbols:[]},source:'TEST_FIXTURE'};
      if(String(path).includes('/api/v3/ticker/24hr'))return{data:[],source:'TEST_FIXTURE'};
      throw new Error('UNEXPECTED_PATH '+path);
    },
    klines:async()=>({candles:[],source:'TEST_FIXTURE'}),
    depth:async()=>({bids:[],asks:[],source:'TEST_FIXTURE'})
  };
  const config={
    auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},
    api:{maxBodyBytes:65536,rateLimitPerMinute:100},
    marketRadar:{minQuoteVolume24h:750000,preMoveBackgroundIntervalMs:600000,preMoveResponseCacheRetryMs:15000}
  };
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider(),marketRadarRest:marketRest});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    server.startPreMoveWatchWorker({intervalMs:600000,initialDelayMs:600000});
    assert.equal(typeof server.runPreMoveWatchScan,'function');
    await server.runPreMoveWatchScan();
    const first=server.preMoveWatchWorkerStatus().worker;
    assert.equal(first.last_scan_status,'FAILED');
    assert.ok(first.last_scan_at);
    assert.ok(first.last_error);
    assert.equal(first.last_attempt_status,'FAILED');
    const preserved={
      last_scan_at:first.last_scan_at,last_scan_status:first.last_scan_status,
      last_duration_ms:first.last_duration_ms,last_error:first.last_error,
      successful_scans:first.successful_scans
    };

    await server.runPreMoveWatchScan();
    const afterCooldown=server.preMoveWatchWorkerStatus().worker;
    assert.equal(afterCooldown.last_attempt_status,'SKIPPED_COOLDOWN');
    assert.equal(afterCooldown.last_attempt_error,'PRE_MOVE_SCAN_RETRY_COOLDOWN');
    assert.equal(afterCooldown.last_scan_at,preserved.last_scan_at);
    assert.equal(afterCooldown.last_scan_status,preserved.last_scan_status);
    assert.equal(afterCooldown.last_duration_ms,preserved.last_duration_ms);
    assert.equal(afterCooldown.last_error,preserved.last_error);
    assert.equal(afterCooldown.successful_scans,preserved.successful_scans);
    assert.equal(afterCooldown.running,false);
    assert.equal(afterCooldown.in_flight,false);
  }finally{
    server.stopPreMoveWatchWorker?.();
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});

test('native FCM registration persists server-side and is reflected by delivery status',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-fcm-registration-')),store=await new DurableStore({dir}).init();
  const installationId='01234567-89ab-4cde-8fab-0123456789ab';
  const fakeProvider={status:()=>({provider:'fcm',enabled:true})};
  const config={auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},
    api:{maxBodyBytes:65536,rateLimitPerMinute:100},push:{provider:'fcm'}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:fakeProvider});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  try{
    const register=await fetch(base+'/api/push/device/register',{method:'POST',
      headers:{'content-type':'application/json'},
      body:JSON.stringify({installation_id:installationId,token:'TEST_FCM_TOKEN_'.repeat(16),notifications_enabled:true})});
    assert.equal(register.status,201);
    const registered=await register.json();
    assert.equal(registered.registered,true);
    assert.equal(registered.installation_id,installationId);
    assert.equal(Object.hasOwn(registered,'fcm_token'),false);

    const statusResponse=await fetch(base+'/api/push/device/status?installation_id='+installationId);
    assert.equal(statusResponse.status,200);
    const status=await statusResponse.json();
    assert.equal(status.provider,'fcm');
    assert.equal(status.registered,true);
    assert.equal(status.delivery_verified,false);
    assert.equal(Object.hasOwn(status,'fcm_token'),false);

    const workerResponse=await fetch(base+'/api/pre-move-radar-status');
    assert.equal(workerResponse.status,200);
    const worker=await workerResponse.json();
    assert.equal(worker.notification_transport.provider,'fcm');
    assert.equal(worker.notification_transport.enabled,true);
    assert.equal(worker.notification_transport.active_subscriptions,1);
    assert.equal(worker.notification_transport.fcm_devices,1);
    assert.equal(worker.notification_transport.physical_device_receipt_count,0);
    assert.equal(worker.notification_transport.physical_device_delivery_verified,false);
    assert.equal(Object.hasOwn(worker.notification_transport,'fcm_token'),false);

    const secondInstallation='11234567-89ab-4cde-8fab-0123456789ab';
    const secondRegistration=await fetch(base+'/api/push/device/register',{method:'POST',
      headers:{'content-type':'application/json'},
      body:JSON.stringify({installation_id:secondInstallation,token:'TEST_FCM_TOKEN_SECOND_'.repeat(12),notifications_enabled:true})});
    assert.equal(secondRegistration.status,201);
    const secondDevice=await store.getFcmDevice(secondInstallation);
    const receivedAt=Date.now();
    await store.appendNotificationAudit({event:'FCM_DEVICE_RECEIPT',event_class:'TEST_FIXTURE',
      provider:'fcm',subscription_id:registered.subscription_id,installation_id:installationId,
      event_id:'TWO_DEVICE_TEST',status:'RECEIVED',server_received_at_ms:receivedAt,
      paper_trading:true,real_order_execution:false});
    const oneReceiptResponse=await fetch(base+'/api/pre-move-radar-status');
    const oneReceiptStatus=await oneReceiptResponse.json();
    assert.equal(oneReceiptStatus.notification_transport.physical_device_receipt_count,1);
    assert.equal(oneReceiptStatus.notification_transport.physical_device_delivery_verified,false,
      'one handset receipt must not verify two-device physical delivery');

    await store.appendNotificationAudit({event:'FCM_DEVICE_RECEIPT',event_class:'TEST_FIXTURE',
      provider:'fcm',subscription_id:secondDevice.id,installation_id:secondInstallation,
      event_id:'TWO_DEVICE_TEST',status:'RECEIVED',server_received_at_ms:receivedAt+1,
      paper_trading:true,real_order_execution:false});
    const twoReceiptResponse=await fetch(base+'/api/pre-move-radar-status');
    const twoReceiptStatus=await twoReceiptResponse.json();
    assert.equal(twoReceiptStatus.notification_transport.fcm_devices,2);
    assert.equal(twoReceiptStatus.notification_transport.physical_device_receipt_count,2);
    assert.equal(twoReceiptStatus.notification_transport.physical_device_delivery_verified,true);
    assert.equal(twoReceiptStatus.notification_transport.physical_device_receipt_window_ms,7*24*60*60*1000);
  }finally{
    server.stopPreMoveWatchWorker?.();
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});

test('TEST_FIXTURE: subscription/settings API requires auth and never returns push keys',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-phase2-api-')),store=await new DurableStore({dir}).init();
  const secret='TEST_FIXTURE_AUTH_SECRET';
  const config={auth:{secret,allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider()});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port,base='http://127.0.0.1:'+port;
  const bad=await fetch(base+'/v1/settings');assert.equal(bad.status,401);
  const token=createSessionToken({userId:'u1',secret,ttlSec:3600}),h={Authorization:'Bearer '+token,'content-type':'application/json'};
  const save=await fetch(base+'/v1/settings',{method:'PUT',headers:h,body:JSON.stringify({enabled:true,symbols:['BTCUSDT'],timeframes:['15m'],minDataQuality:80,minLiquidityQuality:70,signalTypes:['CONFIRMED']})});
  assert.equal(save.status,200);
  const add=await fetch(base+'/v1/subscriptions',{method:'POST',headers:h,body:JSON.stringify(pushSubscription())});assert.equal(add.status,201);
  const got=await add.json();assert.equal(got.subscription.endpoint,pushSubscription().endpoint);assert.equal(Object.hasOwn(got.subscription,'keys'),false);
  const list=await fetch(base+'/v1/subscriptions',{headers:{Authorization:'Bearer '+token}});assert.equal(list.status,200);
  const rows=await list.json();assert.equal(rows.subscriptions.length,1);
  const del=await fetch(base+'/v1/subscriptions/'+rows.subscriptions[0].id,{method:'DELETE',headers:{Authorization:'Bearer '+token}});
  assert.equal(del.status,200);await new Promise(r=>server.close(r));
});

test('TEST_FIXTURE: authenticated config exposes only the VAPID public key and signal detail is retrievable',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-phase2-api-detail-')),store=await new DurableStore({dir}).init();
  const secret='TEST_FIXTURE_AUTH_SECRET',config={auth:{secret,allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100},
    symbols:['BTCUSDT'],timeframes:['4h','1h','15m'],push:{vapidPublicKey:'TEST_FIXTURE_PUBLIC',vapidPrivateKey:'TEST_FIXTURE_PRIVATE'}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const provider=new NoopPushProvider();
  await store.appendSignalAudit({signal_id:'TEST_FIXTURE_SIGNAL_DETAIL',user_id:'u1',source_time:1700000000000,processed_at:1700000001000,
    symbol:'BTCUSDT',timeframe:'15m',price:100,strategy:'CONFIRMED_BREAKOUT',data_quality:95,liquidity_quality:90,
    signal_snapshot:{signal_id:'TEST_FIXTURE_SIGNAL_DETAIL',symbol:'BTCUSDT',direction:'LONG',market:'SPOT',
      strategy:'CONFIRMED_BREAKOUT',signal_type:'CONFIRMED',candle:{timeframe:'15m',open_time:1699999100000,close_time:1700000000000,closed:true},
      scores:{data_quality:95,liquidity_quality:90,confidence_score:'UNKNOWN'},risk_filter:'PASS',
      data_status:{source:'TEST_FIXTURE',stale:false,gaps:false,future_data_detected:false},
      paper_trade:{enabled:true,real_order_execution:false},reason_codes:['TEST_FIXTURE_REASON']}
  });
  const server=createApiServer({config,store,monitor,pushProvider:provider});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port,base='http://127.0.0.1:'+port,token=createSessionToken({userId:'u1',secret,ttlSec:3600});
  const h={Authorization:'Bearer '+token};
  const cfgRes=await fetch(base+'/v1/config',{headers:h});assert.equal(cfgRes.status,200);const cfg=await cfgRes.json();
  assert.equal(cfg.push.vapidPublicKey,'TEST_FIXTURE_PUBLIC');assert.equal('vapidPrivateKey' in cfg.push,false);assert.equal(Object.hasOwn(cfg.push,'vapidPrivateKey'),false);assert.doesNotMatch(JSON.stringify(cfg),/TEST_FIXTURE_PRIVATE/);
  const detail=await fetch(base+'/v1/signals/TEST_FIXTURE_SIGNAL_DETAIL',{headers:h});assert.equal(detail.status,200);const d=await detail.json();
  assert.equal(d.event.signal_snapshot.scores.confidence_score,'UNKNOWN');assert.equal(d.event.signal_snapshot.paper_trade.real_order_execution,false);
  await new Promise(resolve=>server.close(resolve));
});


function publicSnapshot(symbol='BTCUSDT',processedAt=Date.now(),overrides={}){
  const trend={strategy:'MTF_TREND',direction:'LONG',state:'CANDIDATE',score:{trendScore:82}};
  const breakout={strategy:'CONFIRMED_BREAKOUT',direction:'LONG',state:'CONFIRMED',score:{breakoutScore:91}};
  const meanReversion={strategy:'MEAN_REVERSION',direction:'NONE',state:'REJECTED',score:{}};
  const signal={
    signal_id:'TEST_FIXTURE_PUBLIC_SIGNAL',symbol,market:'SPOT',direction:'LONG',strategy:'CONFIRMED_BREAKOUT',
    candle:{timeframe:'15m',open_time:processedAt-899000,close_time:processedAt-1000,closed:true},
    price:{reference:100,entry:100,stop_loss:98,tp1:102,tp2:104,tp3:106},
    scores:{data_quality:95,liquidity_quality:90,confidence_score:'UNKNOWN'},
    risk_filter:'PASS',risk_reasons:[],reason_codes:['TEST_FIXTURE_REASON'],
    data_status:{source:'BINANCE_PUBLIC_REST',stale:false,gaps:false,future_data_detected:false},
    paper_trade:{enabled:true,real_order_execution:false}
  };
  return {symbol,processed_at:processedAt,source_time:signal.candle.close_time,signal,strategies:{trend,breakout,meanReversion},...overrides};
}

async function startTestApi(store,extraConfig={}){
  const config={auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100},
    monitoring:{maxStaleTriggerMs:1800000,minDataQuality:70},...extraConfig};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider()});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  server.unref();
  return {server,base:'http://127.0.0.1:'+server.address().port};
}

test('TEST_FIXTURE: public signal endpoint returns Android-compatible live contract for a fresh snapshot',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-public-signal-fresh-')),store=await new DurableStore({dir}).init();
  await store.putSignalSnapshot('BTCUSDT',publicSnapshot('BTCUSDT',Date.now()-1000));
  const {server,base}=await startTestApi(store);
  const res=await fetch(base+'/api/signal?symbol=BTCUSDT'); assert.equal(res.status,200);
  const body=await res.json();
  assert.equal(body.status,'ok'); assert.equal(body.symbol,'BTCUSDT'); assert.equal(body.meta.live,true);
  assert.equal(body.meta.paper_trading,true); assert.equal(body.meta.real_order_execution,false); assert.equal(body.meta.confidence_score,'UNKNOWN');
  assert.equal(body.signal.price.reference,100); assert.equal(body.signal.scores.trend_score,82); assert.equal(body.signal.scores.breakout_score,91);
  assert.equal(body.signal.scores.mean_reversion_score,null); assert.equal(body.signal.risk_filter,'PASS');
  assert.equal(body.signal.data_status.data_valid,true); assert.equal(body.signal.data_status.stale,false);
  assert.equal(body.signal.strategies.trend.strategy,'MTF_TREND'); assert.equal(body.signal.strategies.breakout.strategy,'CONFIRMED_BREAKOUT');
  assert.equal(body.signal.strategies.meanReversion.strategy,'MEAN_REVERSION');
  assert.ok(Number.isFinite(body.meta.fetch_age_ms)); assert.match(body.meta.as_of, /^20\d{2}-/);
  await new Promise(resolve=>server.close(resolve));
});

test('TEST_FIXTURE: public signal response contains every Android-read field',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-public-signal-fields-')),store=await new DurableStore({dir}).init();
  await store.putSignalSnapshot('BTCUSDT',publicSnapshot('BTCUSDT',Date.now()-1000));
  const {server,base}=await startTestApi(store); const body=await (await fetch(base+'/api/signal?symbol=BTCUSDT')).json();
  for(const key of ['status','symbol','meta','signal','paper_trading','real_order_execution','confidence_score'])assert.ok(Object.hasOwn(body,key),key);
  for(const key of ['live','source','as_of','fetch_age_ms','paper_trading','real_order_execution','confidence_score'])assert.ok(Object.hasOwn(body.meta,key),key);
  for(const key of ['price','scores','risk_filter','risk_reasons','data_status','strategies','reason_codes'])assert.ok(Object.hasOwn(body.signal,key),key);
  for(const key of ['reference','entry','stop_loss','tp1','tp2','tp3'])assert.ok(Object.hasOwn(body.signal.price,key),key);
  for(const key of ['trend_score','breakout_score','mean_reversion_score','data_quality','liquidity_quality','confidence_score'])assert.ok(Object.hasOwn(body.signal.scores,key),key);
  for(const key of ['source','stale','gaps','future_data_detected','data_valid','last_error'])assert.ok(Object.hasOwn(body.signal.data_status,key),key);
  for(const key of ['trend','breakout','meanReversion'])assert.ok(Object.hasOwn(body.signal.strategies,key),key);
  await new Promise(resolve=>server.close(resolve));
});

test('TEST_FIXTURE: stale snapshot returns 503/not_ready and never live=true',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-public-signal-stale-')),store=await new DurableStore({dir}).init();
  const old=Date.now()-1800001; await store.putSignalSnapshot('BTCUSDT',publicSnapshot('BTCUSDT',old));
  const {server,base}=await startTestApi(store); const res=await fetch(base+'/api/signal?symbol=BTCUSDT'); const body=await res.json();
  assert.equal(res.status,503); assert.equal(body.status,'not_ready'); assert.equal(body.meta.live,false); assert.equal(body.signal.data_status.stale,true); assert.equal(body.signal.data_status.last_error,'STALE_SNAPSHOT');
  await new Promise(resolve=>server.close(resolve));
});

test('TEST_FIXTURE: invalid/future snapshot returns 503 and live=false',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-public-signal-invalid-')),store=await new DurableStore({dir}).init();
  const future=publicSnapshot('BTCUSDT',Date.now()-1000); future.signal.data_status.future_data_detected=true;
  await store.putSignalSnapshot('BTCUSDT',future);
  const {server,base}=await startTestApi(store); let res=await fetch(base+'/api/signal?symbol=BTCUSDT'); let body=await res.json();
  assert.equal(res.status,503); assert.equal(body.status,'not_ready'); assert.equal(body.meta.live,false); assert.equal(body.signal.data_status.future_data_detected,true);
  const invalid=publicSnapshot('BTCUSDT',Date.now()-1000); invalid.signal.data_status.gaps=true; await store.putSignalSnapshot('BTCUSDT',invalid);
  res=await fetch(base+'/api/signal?symbol=BTCUSDT'); body=await res.json();
  assert.equal(res.status,503); assert.equal(body.meta.live,false); assert.equal(body.signal.data_status.gaps,true);
  await new Promise(resolve=>server.close(resolve));
});

test('TEST_FIXTURE: missing snapshot returns DATA_UNAVAILABLE and does not fabricate prices',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-public-signal-empty-')),store=await new DurableStore({dir}).init();
  const {server,base}=await startTestApi(store); const res=await fetch(base+'/api/signal?symbol=BTCUSDT'); const body=await res.json();
  assert.equal(res.status,503); assert.equal(body.status,'unavailable'); assert.equal(body.error,'DATA_UNAVAILABLE'); assert.equal(body.meta.live,false); assert.equal(body.signal.price.reference,null); assert.equal(body.signal.scores.data_quality,null);
  await new Promise(resolve=>server.close(resolve));
});

test('TEST_FIXTURE: invalid symbol returns HTTP 400',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-public-signal-symbol-')),store=await new DurableStore({dir}).init();
  const {server,base}=await startTestApi(store); const res=await fetch(base+'/api/signal?symbol=BAD!'); const body=await res.json();
  assert.equal(res.status,400); assert.equal(body.status,'bad_request'); assert.equal(body.error,'INVALID_SYMBOL'); assert.equal(body.meta.live,false);
  await new Promise(resolve=>server.close(resolve));
});

test('TEST_FIXTURE: public signal lookup is symbol-isolated',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-public-signal-isolation-')),store=await new DurableStore({dir}).init();
  await store.putSignalSnapshot('BTCUSDT',publicSnapshot('BTCUSDT',Date.now()-1000));
  const eth=publicSnapshot('ETHUSDT',Date.now()-1000); eth.signal.price.reference=200; await store.putSignalSnapshot('ETHUSDT',eth);
  const {server,base}=await startTestApi(store); const body=await (await fetch(base+'/api/signal?symbol=BTCUSDT')).json();
  assert.equal(body.status,'ok'); assert.equal(body.symbol,'BTCUSDT'); assert.equal(body.signal.price.reference,100);
  await new Promise(resolve=>server.close(resolve));
});

test('TEST_FIXTURE: public signal route is read-only and existing API paths remain present',async()=>{
  const apiSource=await readFile(new URL('../http/api.mjs',import.meta.url),'utf8');
  assert.equal((apiSource.match(/u\.pathname==='\/api\/market-radar'/g)||[]).length,1);
  assert.equal((apiSource.match(/u\.pathname==='\/v1\/signals'/g)||[]).length,1);
  assert.equal((apiSource.match(/const signalPrefix='\/v1\/signals\/'/g)||[]).length,1);
  const route=apiSource.slice(apiSource.indexOf("u.pathname==='/api/signal'"),apiSource.indexOf("if(!u.pathname.startsWith('/v1/'))"));
  assert.doesNotMatch(route,/createOrder|placeOrder|withdraw|account/i);
  assert.match(route,/req\.method==='GET'/);
});


test('TEST_FIXTURE: independent radar status/control and unified alerts preserve radar source/time',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-independent-radar-api-')),store=await new DurableStore({dir}).init();
  const makeRadar=(id,name)=>({
    running:false,
    async start(){this.running=true;},
    async stop(){this.running=false;},
    health(){return{running:this.running,radar:id,radar_name:name,closed_candles_only:true};}
  });
  const early=makeRadar('EARLY_MOVE_RADAR','Radar 1 — Early-Wake');
  const strong=makeRadar('STRONG_MOVE_RADAR','Radar 2 — Strong-Move');
  const rotation=makeRadar('ROTATION_LAG_RADAR','Radar 3 — Rotation/Lag');
  const r4=makeRadar('LIQUIDITY_ABSORPTION_RADAR','Radar 4 — Liquidity Absorption');
  const r5=makeRadar('KAHIR_RADAR','Radar 5 — القاهر');
  await store.appendMoveAlert({id:'R1',radar:'EARLY_MOVE_RADAR',symbol:'R1USDT',processed_at:Date.now()-1000,detected_at:Date.now()-1000,price:1});
  await store.appendLiquidityAbsorptionAlert({id:'R4',radar:'LIQUIDITY_ABSORPTION_RADAR',radar_name:'Radar 4 — Liquidity Absorption',symbol:'R4USDT',processed_at:Date.now(),detected_at:Date.now(),price:2});
  const server=createApiServer({config:{auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100}},store,
    monitor:{health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})},
    pushProvider:new NoopPushProvider(),moveSentinel:early,strongMoveRadar:strong,rotationLagRadar:rotation,liquidityAbsorptionRadar:r4,kahirRadar:r5});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const status=await (await fetch(base+'/api/radar-status')).json();
  assert.equal(status.radars.length,8);assert.equal(status.radars.every(x=>x.running===false),true);
  assert.equal(status.radars.at(5).radar_name,'Radar 6 — يوم القيامة');
  const start=await (await fetch(base+'/api/radar-control?radar=LIQUIDITY_ABSORPTION_RADAR&action=start',{method:'POST'})).json();
  assert.equal(start.running,true);assert.equal(early.running,false);assert.equal(strong.running,false);assert.equal(rotation.running,false);assert.equal(r4.running,true);
  const alerts=await (await fetch(base+'/api/radar-alerts?radar=ALL&limit=10')).json();
  assert.equal(alerts.meta.time_format,'12h');assert.equal(alerts.meta.detected_timezone,'Asia/Aden');
  assert.equal(alerts.alerts[0].radar_name,'Radar 4 — Liquidity Absorption');
  assert.equal('detected_time_12h' in alerts.alerts[0],true);
  const stop=await (await fetch(base+'/api/radar-control?radar=LIQUIDITY_ABSORPTION_RADAR&action=stop',{method:'POST'})).json();
  assert.equal(stop.running,false);assert.equal(r4.running,false);
  const startViaGet=await (await fetch(base+'/api/radar-control?radar=LIQUIDITY_ABSORPTION_RADAR&action=start')).json();
  assert.equal(startViaGet.running,true);assert.equal(r4.running,true);
  const stopViaGet=await (await fetch(base+'/api/radar-control?radar=LIQUIDITY_ABSORPTION_RADAR&action=stop')).json();
  assert.equal(stopViaGet.running,false);assert.equal(r4.running,false);
  await new Promise(resolve=>server.close(resolve));
});


test('TEST_FIXTURE: Professor route exposes fused live intelligence and is independently controllable',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-professor-api-')),store=await new DurableStore({dir}).init(); let ticked=0;
  await store.appendProfessorAlert({id:'P1',radar:'PROFESSOR_RADAR',radar_name:'البروفيسور — استخبارات عامة',symbol:'BTCUSDT',processed_at:Date.now(),detected_at:Date.now()});
  const professor={
    health:()=>({running:true,busy:false,last_scan_at:Date.now(),radar:'PROFESSOR_RADAR',radar_name:'البروفيسور — استخبارات عامة'}),
    tick:async()=>{ticked++;},
    snapshot:()=>({radar:'PROFESSOR_RADAR',radar_name:'البروفيسور — استخبارات عامة',as_of:new Date().toISOString(),universe:{eligible_spot_symbols:100,mentioned_symbols:2,deep_scanned:2},streams:{count:3,live_count:2,source_status:'LIVE',items:[]},news:{count:8,source_status:'LIVE',items:[]},candidates:[],meta:{live:true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}})
  };
  const server=createApiServer({config:{auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100}},store,
    monitor:{health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})},pushProvider:new NoopPushProvider(),professorRadar:professor});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const status=await (await fetch('http://127.0.0.1:'+server.address().port+'/api/radar-status')).json();
    assert.equal(status.radars.length,9);assert.equal(status.radars.at(-1).radar_name,'البروفيسور — استخبارات عامة');
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/professor-radar?scan=1&limit=10');
    assert.equal(res.status,200);const body=await res.json();assert.equal(ticked,1);assert.equal(body.meta.radar,'PROFESSOR_RADAR');assert.equal(body.alerts.length,1);assert.equal(body.alerts[0].radar_name,'البروفيسور — استخبارات عامة');
    assert.equal(body.meta.real_order_execution,false);
  }finally{await new Promise(resolve=>server.close(resolve));}
});

test('TEST_FIXTURE: Kahir route can trigger an immediate scan without requiring prior alerts',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-kahir-api-')),store=await new DurableStore({dir}).init();
  let ticked=0;
  const kahir={
    health:()=>({running:true,busy:false,radar:'KAHIR_RADAR',radar_name:'Radar 5 — القاهر'}),
    tick:async()=>{ticked++;},
    snapshot:()=>({radar:'KAHIR_RADAR',radar_name:'Radar 5 — القاهر',as_of:new Date().toISOString(),universe:{scanned:0,deep_scanned:0,eligible_spot_symbols:0},candidates:[],meta:{live:true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}})
  };
  const {server,base}=await startTestApi(store,{});
  // Recreate with the Kahir dependency because startTestApi has no Kahir instance.
  await new Promise(resolve=>server.close(resolve));
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server2=createApiServer({config:{auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100}},
    store,monitor,pushProvider:new NoopPushProvider(),kahirRadar:kahir});
  await new Promise(resolve=>server2.listen(0,'127.0.0.1',resolve));
  const res=await fetch('http://127.0.0.1:'+server2.address().port+'/api/kahir-radar?limit=20&scan=1');
  assert.equal(res.status,200);
  assert.equal(ticked,1);
  const body=await res.json();
  assert.equal(body.meta.radar,'KAHIR_RADAR');
  await new Promise(resolve=>server2.close(resolve));
});


test('TEST_FIXTURE: Kahir immediate scan failure returns resilient status instead of HTTP 503',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-kahir-api-failure-')),store=await new DurableStore({dir}).init();
  const kahir={
    health:()=>({running:true,busy:false,last_scan_at:null,last_error:'TRANSIENT_BINANCE_FAILURE',radar:'KAHIR_RADAR',radar_name:'Radar 5 — القاهر'}),
    tick:async()=>{throw new Error('TRANSIENT_BINANCE_FAILURE');},
    snapshot:()=>({radar:'KAHIR_RADAR',radar_name:'Radar 5 — القاهر',as_of:null,universe:{scanned:0,deep_scanned:0,eligible_spot_symbols:0},candidates:[],meta:{live:true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}})
  };
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'},monitoring:{running:true}})};
  const server=createApiServer({config:{auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100}},store,monitor,pushProvider:new NoopPushProvider(),kahirRadar:kahir});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/kahir-radar?limit=20&scan=1');
    assert.equal(res.status,200);
    const body=await res.json();
    assert.equal(body.meta.radar,'KAHIR_RADAR');
    assert.equal(body.scan.requested,true);
    assert.match(String(body.scan.error),/TRANSIENT_BINANCE_FAILURE/);
  }finally{await new Promise(resolve=>server.close(resolve));}
});

test('TEST_FIXTURE: Falcon Eye history remains retrievable when the live scanner instance is unavailable',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-falcon-history-api-'));
  const store=await new DurableStore({dir}).init();
  await store.appendFalconEyeAlert({
    id:'TEST_FIXTURE_FALCON_ALERT_1700000000000',
    radar:'FALCON_EYE_RADAR',radar_name:'Radar 9 — عين الصقر',
    symbol:'TESTUSDT',price:0.01234,price_at_detection:0.01234,
    detected_at:1700000000000,processed_at:1700000000000,
    detected_time_12h:'08:13:20 PM',detected_timezone:'Asia/Aden',
    eligible:true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'
  });
  const {server,base}=await startTestApi(store);
  const response=await fetch(base+'/api/falcon-eye-radar?since=0&limit=10&scan=0');
  assert.equal(response.status,200);
  const body=await response.json();
  assert.equal(body.radar,'FALCON_EYE_RADAR');
  assert.equal(body.meta.live,false);
  assert.equal(body.meta.paper_trading,true);
  assert.equal(body.meta.real_order_execution,false);
  assert.equal(body.meta.confidence_score,'UNKNOWN');
  assert.equal(body.alerts.length,1);
  assert.equal(body.alerts[0].symbol,'TESTUSDT');
  assert.equal(body.alerts[0].price_at_detection,0.01234);
  assert.equal(body.alerts[0].detected_at,1700000000000);
  await new Promise(resolve=>server.close(resolve));
});


test('TEST_FIXTURE: unified radar alert replay returns all historical pages oldest-first without cursor gaps',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-unified-alert-replay-'));
  const store=await new DurableStore({dir}).init();
  for(let i=0;i<620;i++){
    const at=100000+Math.floor(i/3);
    await store.appendLiquidityAbsorptionAlert({
      id:'RADAR4:'+String(i).padStart(4,'0'),radar:'LIQUIDITY_ABSORPTION_RADAR',
      symbol:'TESTUSDT',event:'TEST_FIXTURE',processed_at:at,detected_at:at,
      price:0.1234,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'
    });
  }
  await store.appendFalconEyeAlert({
    id:'FALCON:offline-history',radar:'FALCON_EYE_RADAR',symbol:'OGNUSDT',
    processed_at:100000,detected_at:100000,price:0.1234,
    paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'
  });
  await store.appendCoinHunterAlert({
    id:'COINHUNTER:offline-history',radar:'COIN_HUNTER_RADAR',symbol:'OGNUSDT',
    processed_at:99998,detected_at:99998,price:0.1234,
    paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'
  });
  await store.appendWhaleAccumulationAlert({
    id:'WHALE:offline-history',radar:'WHALE_ACCUMULATION_RADAR',symbol:'CTSIUSDT',
    processed_at:99999,detected_at:99999,price:0.2345,
    paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'
  });
  const server=createApiServer({
    config:{auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100}},
    store,monitor:{health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})},
    pushProvider:new NoopPushProvider(),liquidityAbsorptionRadar:{health:()=>({running:false})},coinHunterRadar:{health:()=>({running:true})},whaleAccumulationRadar:{health:()=>({running:true})}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const base='http://127.0.0.1:'+server.address().port;
    const seen=[];
    let cursorAt=0,cursorId='',hasMore=true;
    let pageCount=0;
    while(hasMore){
      const query=new URLSearchParams({radar:'LIQUIDITY_ABSORPTION_RADAR',limit:'50',since:String(cursorAt),since_id:cursorId,oldest_first:'1'});
      const response=await fetch(base+'/api/radar-alerts?'+query.toString());
      assert.equal(response.status,200);
      const body=await response.json();
      assert.equal(body.oldest_first,true);
      assert.equal(body.meta.paper_trading,true);
      assert.equal(body.meta.real_order_execution,false);
      assert.ok(Array.isArray(body.alerts));
      seen.push(...body.alerts.map(x=>x.id));
      hasMore=body.has_more===true;
      cursorAt=Number(body.next_cursor?.since||cursorAt);
      cursorId=String(body.next_cursor?.since_id||cursorId);
      pageCount++;
      assert.ok(pageCount<=14,'replay must drain with bounded pages');
    }
    assert.equal(pageCount,13);
    assert.equal(seen.length,620);
    assert.equal(new Set(seen).size,620,'no alert may be repeated');
    assert.equal(seen[0],'RADAR4:0000');
    assert.equal(seen[49],'RADAR4:0049');
    assert.equal(seen[50],'RADAR4:0050','equal-time alerts after a page boundary must replay');
    assert.equal(seen[129],'RADAR4:0129');
    assert.equal(seen[619],'RADAR4:0619');
    assert.ok(seen.every((id,index)=>id==='RADAR4:'+String(index).padStart(4,'0')),
      'more than 500 durable alerts must replay exactly once, in order, including every equal-time boundary');
    const allSeen=[];
    let allAt=0,allId='',allMore=true,allPages=0;
    while(allMore){
      const allQuery=new URLSearchParams({radar:'ALL',limit:'50',since:String(allAt),since_id:allId,oldest_first:'1'});
      const allReplay=await (await fetch(base+'/api/radar-alerts?'+allQuery.toString())).json();
      assert.equal(allReplay.oldest_first,true);
      allSeen.push(...allReplay.alerts.map(x=>x.id));
      allMore=allReplay.has_more===true;
      allAt=Number(allReplay.next_cursor?.since??allAt);
      allId=String(allReplay.next_cursor?.since_id??allId);
      allPages++;
      assert.ok(allPages<=14,'all radar archives should replay in bounded pages');
    }
    assert.equal(allPages,13);
    assert.equal(allSeen.length,623);
    assert.equal(new Set(allSeen).size,623);
    assert.ok(allSeen.includes('COINHUNTER:offline-history'));
    assert.ok(allSeen.includes('WHALE:offline-history'));
    assert.ok(allSeen.includes('FALCON:offline-history'));
    assert.equal(allSeen[0],'COINHUNTER:offline-history');
    assert.equal(allSeen[1],'WHALE:offline-history');
    assert.equal(allSeen[622],'RADAR4:0619');
  }finally{
    await new Promise(resolve=>server.close(resolve));
  }
});


test('TEST_FIXTURE: analyst review queue exposes bounded review status and fresh assessments only as live',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-analyst-review-api-')),store=await new DurableStore({dir}).init();
  let requestedSymbols=[];
  const multiAnalystRadar={
    radarReviewQueueSnapshot:()=>({pending_count:1,max_queue:200,pending_reviews:[{symbol:'BTCUSDT',age_ms:500}]}),
    latestAssessments:({limit,symbols}={})=>{
      requestedSymbols=symbols;
      return [{symbol:'BTCUSDT',age_ms:500,fresh:true,data_valid:true,specialists_complete:true,final_analyst_complete:true}];
    },
    health:()=>({running:true,scan_count:4,last_error:null})
  };
  const config={auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider(),multiAnalystRadar});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const base='http://127.0.0.1:'+server.address().port;
    const response=await fetch(base+'/api/analyst-review-queue?symbols=BTCUSDT,BOGUS!,ETHUSDT&limit=10');
    assert.equal(response.status,200);
    const body=await response.json();
    assert.equal(body.radar,'MULTI_ANALYST_REVIEW_QUEUE');
    assert.equal(body.queue.pending_count,1);
    assert.deepEqual(requestedSymbols,['BTCUSDT','ETHUSDT']);
    assert.equal(body.latest_assessments[0].specialists_complete,true);
    assert.equal(body.meta.live,true);
    assert.equal(body.meta.paper_trading,true);
    assert.equal(body.meta.real_order_execution,false);
    assert.equal(body.execution_model.analyst_count,20);
    assert.equal(body.execution_model.independent_generative_models,0);
  }finally{
    await new Promise(resolve=>server.close(resolve));
  }
});


test('TEST_FIXTURE: Market Radar returns a quick warming response, caches real scans, and refreshes stale snapshots once',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-market-radar-cache-')),store=await new DurableStore({dir}).init();
  const calls={'/api/v3/exchangeInfo':0,'/api/v3/ticker/24hr':0};
  const marketRest={
    request:async path=>{
      if(Object.hasOwn(calls,path))calls[path]++;
      if(path==='/api/v3/exchangeInfo')return{data:{symbols:[]},source:'TEST_FIXTURE'};
      if(path==='/api/v3/ticker/24hr')return{data:[],source:'TEST_FIXTURE'};
      throw new Error('UNEXPECTED_PATH');
    },
    klines:async()=>{throw new Error('UNEXPECTED_KLINES');},
    depth:async()=>{throw new Error('UNEXPECTED_DEPTH');}
  };
  const config={
    auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},
    api:{maxBodyBytes:65536,rateLimitPerMinute:100},
    marketRadar:{responseCacheTtlMs:5000,responseCacheMaxStaleMs:30000,responseCacheRetryMs:5000}
  };
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider(),marketRadarRest:marketRest});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  server.unref();
  const base='http://127.0.0.1:'+server.address().port+'/api/market-radar?quote=USDT&limit=6';
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  try{
    const first=await fetch(base);
    assert.equal(first.status,200);
    const warming=await first.json();
    assert.equal(warming.meta.response_cache.mode,'SCAN_IN_PROGRESS');
    assert.equal(warming.meta.live,false);
    assert.equal(warming.meta.paper_trading,true);
    assert.equal(warming.meta.real_order_execution,false);

    let fresh=null;
    for(let attempt=0;attempt<30;attempt++){
      await delay(20);
      const response=await fetch(base);
      const body=await response.json();
      if(response.status===200&&body.meta?.response_cache?.mode==='HIT'){
        fresh={response,body};break;
      }
    }
    assert.ok(fresh,'market scan must become available from cache after the background scan');
    assert.deepEqual(fresh.body.candidates,[]);
    assert.equal(calls['/api/v3/exchangeInfo'],1);
    assert.equal(calls['/api/v3/ticker/24hr'],1);

    await delay(5200);
    const staleResponse=await fetch(base);
    assert.equal(staleResponse.status,200);
    const stale=await staleResponse.json();
    assert.equal(stale.meta.response_cache.mode,'STALE_WHILE_REVALIDATING');
    assert.equal(stale.meta.live,false);

    let refreshed=false;
    for(let attempt=0;attempt<30;attempt++){
      await delay(20);
      const response=await fetch(base);
      const body=await response.json();
      if(response.status===200&&body.meta?.response_cache?.mode==='HIT'){
        refreshed=true;break;
      }
    }
    assert.equal(refreshed,true,'stale snapshot should refresh asynchronously and then become a cache hit');
    assert.equal(calls['/api/v3/exchangeInfo'],2);
    assert.equal(calls['/api/v3/ticker/24hr'],2);
  }finally{
    await new Promise(resolve=>server.close(resolve));
  }
});


test('read-only radar outcome endpoint reports all twelve archives and worker status without inventing rates',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-radar-outcomes-api-')),store=await new DurableStore({dir}).init();
  const config={auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const state=emptyRadarSignalOutcomeState();
  state.records.push({
    signal_id:'RADAR_9|API_TEST',radar:'RADAR_9',symbol:'ABCUSDT',stage:'BREAKOUT_DEVELOPING',
    signal_class:'EMITTED_ALERT',detected_at:Date.now()-60_000,entry_price:1,baseline_status:'COMPLETE',
    outcomes:{'5m':{status:'COMPLETE',sample_quality:'HISTORICAL_CLOSED_OHLC',close_return_pct:0.5,
      max_favorable_pct:1.2,max_adverse_pct:-0.4}}
  });
  state.records.push({
    signal_id:'RADAR_9|API_WATCH',radar:'RADAR_9',symbol:'XYZUSDT',stage:'WATCH_EARLY',
    signal_class:'WATCH_ONLY',watch_only:true,entry_eligible:false,
    detected_at:Date.now()-60_000,entry_price:2,baseline_status:'COMPLETE',
    outcomes:{'5m':{status:'COMPLETE',sample_quality:'HISTORICAL_CLOSED_OHLC',close_return_pct:0.8,
      max_favorable_pct:2.0,max_adverse_pct:-0.2}}
  });
  await store.updateRadarSignalOutcomes(()=>state);
  const worker={snapshot:()=>({service:'RADAR_SIGNAL_OUTCOME_WORKER_V1',running:true,busy:false,last_error:null,
    last_pass:{ok:true,rest_requests:1,request_budget:2},policy:{paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider(),radarSignalOutcomeWorker:worker});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  server.unref();
  try{
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/radar-outcomes');
    assert.equal(response.status,200);
    const body=await response.json();
    assert.equal(body.version,'RADAR_SIGNAL_OUTCOME_REPORT_V1');
    assert.equal(body.scope,'EMITTED_ALERTS_WITH_SEPARATE_WATCH_ONLY_OUTCOME_COHORT');
    assert.equal(body.by_radar.length,12);
    const hawkeye=body.by_radar.find(x=>x.radar==='RADAR_9');
    assert.equal(hawkeye.archived_signals,1);
    assert.equal(hawkeye.emitted_alerts,1);
    assert.equal(hawkeye.watch_only_observations,1);
    assert.equal(hawkeye.horizons['5m'].completed_samples,1);
    assert.equal(hawkeye.horizons['5m'].rate_status,'INSUFFICIENT_SAMPLE');
    assert.equal(hawkeye.horizons['5m'].max_favorable_gte_1pct_rate,null);
    assert.equal(hawkeye.watch_only_horizons['5m'].completed_samples,1);
    assert.equal(body.summary.archived_signals,1);
    assert.equal(body.summary.watch_only_observations,1);
    assert.equal(body.summary.tracked_observations,2);
    assert.equal(body.interpretation.watch_only_observations_measured_separately,true);
    assert.equal(body.interpretation.watch_only_observations_are_not_entry_signals,true);
    assert.equal(body.worker.running,true);
    assert.equal(body.policy.real_order_execution,false);
    assert.equal(body.interpretation.misses_not_measured_by_this_report,true);
  }finally{
    await new Promise(resolve=>server.close(resolve));
  }
});


test('TEST_FIXTURE: cold multi-analyst cache returns explicit WARMING without waiting for the full scan',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-multi-analyst-warming-')),store=await new DurableStore({dir}).init();
  let resolveScan;
  let scanCalls=0;
  const pendingScan=new Promise(resolve=>{resolveScan=resolve;});
  const multiAnalystRadar={
    config:{quote:'USDT',returnLimit:1,minQuoteVolume24h:300000,universeRefreshMs:1800000,deepConcurrency:3,deepKlines:220,continuousIntervalMs:60000},
    running:true,busy:null,
    monitorStats:{scan_count:0,last_scan_at:null,last_error:null,next_scan_at:null,last_scan_successful:false},
    getCached(){return null;},
    scan(){
      scanCalls++;
      this.busy=pendingScan;
      return pendingScan;
    },
    radarReviewQueueSnapshot(){return{pending_count:0,max_queue:200};}
  };
  const config={auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider(),multiAnalystRadar});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  try{
    const started=Date.now();
    const response=await fetch(base+'/api/multi-analyst?quote=USDT&limit=1');
    const elapsed=Date.now()-started;
    assert.equal(response.status,200);
    assert.ok(elapsed<1000,'cold-cache request should not block on the full analyst scan');
    const body=await response.json();
    assert.equal(body.status,'warming');
    assert.equal(body.radar,'MULTI_ANALYST');
    assert.equal(body.meta.live,false);
    assert.equal(body.meta.analyst_readiness,'WARMING');
    assert.equal(body.meta.analyst_count,20);
    assert.equal(body.meta.specialist_count,19);
    assert.equal(body.scan.completed,false);
    assert.equal(body.scan.error,'SCAN_STARTED');
    assert.equal(body.scan.last_error,null);
    assert.equal(body.monitoring.last_error,null);
    assert.equal(body.diagnostics.scan_failure_count,0);
    assert.deepEqual(body.candidates,[]);
    assert.deepEqual(body.watchlist,[]);
    assert.equal(scanCalls,1);

    const second=await fetch(base+'/api/multi-analyst?quote=USDT&limit=1');
    assert.equal(second.status,200);
    const next=await second.json();
    assert.equal(next.status,'warming');
    assert.equal(next.meta.live,false);
    assert.equal(next.scan.error,'SCAN_IN_PROGRESS');
    assert.equal(scanCalls,1,'parallel cold requests must not start duplicate full scans');
  }finally{
    resolveScan?.({});
    multiAnalystRadar.busy=null;
    await new Promise(resolve=>server.close(resolve));
  }
});


test('TEST_FIXTURE: forced multi-analyst scan failures expose the actual error instead of zeroed WARMING diagnostics',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-multi-analyst-scan-failure-')),store=await new DurableStore({dir}).init();
  const multiAnalystRadar={
    config:{quote:'USDT',returnLimit:1,minQuoteVolume24h:300000,universeRefreshMs:1800000,deepConcurrency:3,deepKlines:220,continuousIntervalMs:60000},
    running:true,busy:null,
    monitorStats:{scan_count:2,last_scan_at:'2026-10-23T20:00:00.000Z',last_error:null,next_scan_at:null,last_scan_successful:true},
    getCached(){return null;},
    async scan(){throw new Error('BINANCE_HTTP_451');},
    radarReviewQueueSnapshot(){return{pending_count:0,max_queue:200};}
  };
  const config={auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider(),multiAnalystRadar});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/multi-analyst?quote=USDT&limit=1&scan=1&_ts=forced-failure-test');
    assert.equal(response.status,200);
    const body=await response.json();
    assert.equal(body.status,'not_ready');
    assert.equal(body.error,'BINANCE_HTTP_451');
    assert.equal(body.scan.completed,false);
    assert.equal(body.scan.error,'BINANCE_HTTP_451');
    assert.equal(body.meta.analysis_mode,'SCAN_FAILED');
    assert.equal(body.monitoring.last_error,'BINANCE_HTTP_451');
    assert.equal(body.monitoring.last_scan_successful,false);
    assert.equal(body.diagnostics.scan_failure_count,1);
    assert.equal(body.diagnostics.last_scan_error,'BINANCE_HTTP_451');
    assert.match(body.diagnostics.scan_errors.at(-1).error,/BINANCE_HTTP_451/);
  }finally{
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});


test('TEST_FIXTURE: exact failed analyst request is returned instead of restarting against an older cache',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-multi-analyst-stale-cache-failure-')),store=await new DurableStore({dir}).init();
  let scanCalls=0;
  const cached={
    status:'complete',radar:'MULTI_ANALYST',as_of:'2026-10-23T20:00:00.000Z',
    universe:{quote:'USDT',eligible_spot_symbols:500,discovery_pool:10,deep_scan_pool:2,scanned:2,returned:1},
    summary:{strong_candidates:0,candidates:0,qualified:0,watch:0,rejected:2},
    candidates:[],watchlist:[],lab_results:[],
    meta:{live:true,paper_trading:true,real_order_execution:false,analysis_mode:'FORCED_SCAN',request_id:'older-request'}
  };
  const multiAnalystRadar={
    config:{quote:'USDT',returnLimit:1,minQuoteVolume24h:300000,universeRefreshMs:1800000,deepConcurrency:1,deepKlines:120,continuousIntervalMs:60000},
    running:true,busy:null,
    monitorStats:{
      scan_count:7,last_scan_at:'2026-10-23T20:00:00.000Z',
      last_error:'HTTP_451 host=api-gcp.binance.com',last_scan_successful:false,
      active_scan_started_at:null,last_request_id:'failed-request',last_request_status:'FAILED',
      last_request_error:'HTTP_451 host=api-gcp.binance.com'
    },
    getCached(){return cached;},
    scan(){scanCalls++;throw new Error('FAILED_REQUEST_MUST_NOT_BE_RETRIED');},
    radarReviewQueueSnapshot(){return{pending_count:0,max_queue:200};}
  };
  const config={auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider(),multiAnalystRadar});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const response=await fetch('http://127.0.0.1:'+server.address().port+
      '/api/multi-analyst?quote=USDT&limit=1&scan=1&progress=1&summary=1&_ts=failed-request');
    assert.equal(response.status,200);
    const body=await response.json();
    assert.equal(body.status,'not_ready');
    assert.equal(body.error,'HTTP_451 host=api-gcp.binance.com');
    assert.equal(body.scan.completed,false);
    assert.equal(body.meta.analysis_mode,'SCAN_FAILED');
    assert.equal(body.meta.request_id,'failed-request');
    assert.equal(scanCalls,0,'a progress poll must not start another scan after this exact request has failed');
  }finally{
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});

test('TEST_FIXTURE: Pre-Move Radar reuses an active radar REST client when the dedicated scanner client is omitted',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-pre-move-fallback-api-')),store=await new DurableStore({dir}).init();
  const marketRest={
    request:async path=>{
      if(String(path).includes('/api/v3/exchangeInfo'))return{data:{symbols:[]},source:'TEST_FIXTURE'};
      if(String(path).includes('/api/v3/ticker/24hr'))return{data:[],source:'TEST_FIXTURE'};
      throw new Error('UNEXPECTED_PATH '+path);
    },
    klines:async()=>{throw new Error('UNEXPECTED_KLINES');},
    depth:async()=>{throw new Error('UNEXPECTED_DEPTH');}
  };
  const config={
    auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},
    api:{maxBodyBytes:65536,rateLimitPerMinute:100},
    marketRadar:{minQuoteVolume24h:750000,deepConcurrency:2,deepKlines:160}
  };
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({
    config,store,monitor,pushProvider:new NoopPushProvider(),
    earlyExpansionRadar:{rest:marketRest}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/pre-move-radar?quote=USDT&limit=10');
    assert.equal(response.status,200);
    const body=await response.json();
    assert.equal(body.status,'refreshing','first request must return immediately while the expensive market scan runs in the background');
    assert.equal(body.meta.radar,'PRE_MOVE');
    assert.equal(body.meta.response_cache.mode,'SCAN_IN_PROGRESS');
    assert.equal(body.source,'Binance Public REST');
    assert.equal(body.meta.paper_trading,true);
    assert.equal(body.meta.real_order_execution,false);
    assert.equal(body.meta.live,false);
    assert.deepEqual(body.candidates,[]);

    let completed=null;
    for(let attempt=0;attempt<30;attempt++){
      await new Promise(resolve=>setTimeout(resolve,10));
      const next=await fetch('http://127.0.0.1:'+server.address().port+'/api/pre-move-radar?quote=USDT&limit=10');
      completed=await next.json();
      if(completed.status==='error')break;
    }
    assert.equal(completed?.status,'error','a scan with no valid market data must fail closed rather than become a ready result');
    assert.equal(completed?.reason,'PRE_MOVE_NO_VALID_LIVE_DATA');
  }finally{
    await new Promise(resolve=>server.close(resolve));
  }
});


test('TEST_FIXTURE: forced analyst polling returns only the matching request scan, never an older cache entry',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-multi-analyst-background-')),store=await new DurableStore({dir}).init();
  let releaseScan=null,scanFlight=null,scanCalls=0,cached=null;
  const completed={
    status:'complete',radar:'MULTI_ANALYST',as_of:'2026-10-24T12:00:00.000Z',source:'BINANCE_PUBLIC_REST',
    universe:{quote:'USDT',eligible_spot_symbols:500,discovery_pool:24,deep_scan_pool:12,scanned:12,returned:2},
    market_context:{regime:'MIXED',median_24h_change_pct:0.8,positive_breadth_pct:53},
    summary:{strong_candidates:1,candidates:2,qualified:1,watch:1,rejected:9},
    candidates:[{symbol:'TESTUSDT',verdict:'CANDIDATE'}],watchlist:[],
    diagnostics:{duration_ms:18000,attempted_analyses:12,successful_analyses:12,gate_rejected:2,failed_analyses:0,scan_failure_count:0,scan_errors:[]},
    meta:{live:true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN',analysis_mode:'FORCED_SCAN',analyst_count:20,specialist_count:19}
  };
  const multiAnalystRadar={
    config:{quote:'USDT',returnLimit:1,minQuoteVolume24h:300000,universeRefreshMs:1800000,deepConcurrency:3,deepKlines:220,continuousIntervalMs:60000},
    running:true,busy:null,
    monitorStats:{scan_count:0,last_scan_at:null,last_error:null,last_failed_at:null,next_scan_at:null,last_scan_successful:false,active_scan_started_at:null},
    getCached(){return cached;},
    scan({requestId}={}){
      scanCalls++;
      this.monitorStats.active_scan_started_at=new Date().toISOString();
      const scanResult={...completed,meta:{...completed.meta,request_id:requestId||null}};
      scanFlight=new Promise(resolve=>{
        releaseScan=()=>resolve(scanResult);
      }).then(value=>{
        cached=value;
        this.monitorStats.scan_count++;
        this.monitorStats.last_scan_at=value.as_of;
        this.monitorStats.last_scan_successful=true;
        this.monitorStats.last_error=null;
        this.monitorStats.active_scan_started_at=null;
        this.busy=null;
        return value;
      });
      this.busy=scanFlight;
      return scanFlight;
    },
    radarReviewQueueSnapshot(){return{pending_count:0,max_queue:200};}
  };
  const config={auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider(),multiAnalystRadar});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  try{
    const started=Date.now();
    const first=await fetch(base+'/api/multi-analyst?quote=USDT&limit=1&scan=1&background=1&_ts=background-test');
    assert.ok(Date.now()-started<1000,'background scan request must return before the full scan completes');
    assert.equal(first.status,202);
    const warming=await first.json();
    assert.equal(warming.status,'warming');
    assert.equal(warming.scan.error,'SCAN_STARTED');
    assert.equal(warming.meta.live,false);
    assert.equal(scanCalls,1);

    const inProgress=await fetch(base+'/api/multi-analyst?quote=USDT&limit=1&scan=1&progress=1&_ts=background-test');
    assert.equal(inProgress.status,202);
    const progressBody=await inProgress.json();
    assert.equal(progressBody.status,'warming');
    assert.equal(progressBody.scan.error,'SCAN_IN_PROGRESS');
    assert.ok(progressBody.diagnostics.duration_ms>=0);
    assert.equal(scanCalls,1,'progress polling must not duplicate the active scan');

    releaseScan();
    await scanFlight;
    const finalResponse=await fetch(base+'/api/multi-analyst?quote=USDT&limit=1&scan=1&progress=1&_ts=background-test');
    assert.equal(finalResponse.status,200);
    const finalBody=await finalResponse.json();
    assert.equal(finalBody.meta.live,true);
    assert.equal(finalBody.meta.analysis_mode,'FORCED_SCAN');
    assert.equal(finalBody.scan.completed,true);
    assert.equal(finalBody.universe.scanned,12);
    assert.equal(finalBody.candidates[0].symbol,'TESTUSDT');
    assert.equal(finalBody.meta.request_id,'background-test');

    const compactResponse=await fetch(base+'/api/multi-analyst?quote=USDT&limit=1&scan=1&progress=1&summary=1&_ts=background-test');
    assert.equal(compactResponse.status,200);
    const compactBody=await compactResponse.json();
    assert.equal(compactBody.status,'ready');
    assert.equal(compactBody.meta.analysis_mode,'FORCED_SCAN');
    assert.equal(compactBody.scan.completed,true);
    assert.equal(compactBody.meta.request_id,'background-test');
    assert.deepEqual(compactBody.result_counts,{candidates:1,watchlist:0,lab_results:0});
    assert.equal(Object.hasOwn(compactBody,'lab_results'),false);
    assert.ok(JSON.stringify(compactBody).length<JSON.stringify(finalBody).length);

    // A fresh poll with another ID must not relabel the old cache as FORCED_SCAN.
    cached={...completed,meta:{...completed.meta,request_id:'previous-request'}};
    const nextStart=await fetch(base+'/api/multi-analyst?quote=USDT&limit=1&scan=1&progress=1&_ts=fresh-request');
    assert.equal(nextStart.status,202);
    const nextWarming=await nextStart.json();
    assert.equal(nextWarming.scan.error,'SCAN_STARTED');
    assert.equal(scanCalls,2,'an unrelated cached scan cannot satisfy a new forced-scan request');
    releaseScan();
    await scanFlight;
    const freshResponse=await fetch(base+'/api/multi-analyst?quote=USDT&limit=1&scan=1&progress=1&_ts=fresh-request');
    assert.equal(freshResponse.status,200);
    const freshBody=await freshResponse.json();
    assert.equal(freshBody.scan.completed,true);
    assert.equal(freshBody.meta.request_id,'fresh-request');
    assert.equal(scanCalls,2);
  }finally{
    releaseScan?.();
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});


test('TEST_FIXTURE: Joker scan endpoint honors scan=1 and returns live candidate diagnostics',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-joker-live-api-')),store=await new DurableStore({dir}).init();let tickCalls=0;
  const joker={busy:false,health:()=>({running:true,busy:false,last_scan_at:Date.now(),last_error:null,alerts_emitted:0,watch_alerts_emitted:1,
      decision_diagnostics:{evaluated:12,core_eligible:0,watch_candidates:3,notification_gate_rejected:1,top_rejection_reasons:[{reason:'ANTI_CHASE_PRICE_WINDOW_BLOCKED',count:8}]},algorithms:['BUYER_TRADE_ACCELERATION']}),
    tick:async()=>{tickCalls++;return true;},snapshot:()=>[{symbol:'TESTUSDT',watch_only:true,entry_eligible:false,eligible:false,opportunity_score:74,watch_reason_codes:['WATCH_ONLY']}]};
  const config={auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100},rotationRadar:{minScore:78,minConfirmations:4}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider(),rotationLagRadar:joker});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const base='http://127.0.0.1:'+server.address().port,response=await fetch(base+'/api/rotation-lag-radar?limit=10&scan=1');
    assert.equal(response.status,200);const body=await response.json();assert.equal(tickCalls,1);assert.equal(body.scan.completed,true);
    assert.equal(body.meta.radar,'ROTATION_LAG_RADAR');assert.equal(body.meta.paper_trading,true);assert.equal(body.meta.real_order_execution,false);
    assert.equal(body.candidates[0].symbol,'TESTUSDT');assert.equal(body.diagnostics.evaluated,12);assert.equal(body.monitoring.watch_alerts_emitted,1);
    const second=await fetch(base+'/api/rotation-lag-radar?limit=10');assert.equal(second.status,200);assert.equal(tickCalls,1);
  }finally{await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});}
});


test('GET /api/radar-missed-movers correlates sampled rises with the twelve archived radar sources',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-missed-mover-api-'));
  const store=await new DurableStore({dir}).init();
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({
    config:{auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:100}},
    store,monitor,pushProvider:new NoopPushProvider()
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  server.unref();
  const minute=60_000,now=Date.now(),startAt=now-25*minute;
  try{
    const archiveSeed={symbol:'ZZZUSDT',detected_at:startAt-10*minute,processed_at:startAt-10*minute,price:1,stage:'ARCHIVE_COVERAGE_FIXTURE'};
    const archiveWriters=[
      ['RADAR_1','appendMoveAlert'],['RADAR_2','appendStrongMoveAlert'],['RADAR_3','appendRotationAlert'],
      ['RADAR_4','appendLiquidityAbsorptionAlert'],['RADAR_5','appendKahirAlert'],['RADAR_6','appendDoomsdayAlert'],
      ['RADAR_7','appendAlMuqawimAlert'],['RADAR_8','appendEarlyExpansionAlert'],['RADAR_9','appendFalconEyeAlert'],
      ['RADAR_10','appendCoinHunterAlert'],['RADAR_11','appendWhaleAccumulationAlert'],['RADAR_12','appendProfessorAlert']
    ];
    for(const [radar,method] of archiveWriters){
      const writer=store[method];
      assert.equal(typeof writer,'function',method+' must exist');
      await writer.call(store,{...archiveSeed,id:'SEED-'+radar,radar});
    }
    await store.appendRotationAlert({
      id:'CAPTURE-BBB',radar:'RADAR_3',symbol:'BBBUSDT',
      detected_at:null,processed_at:startAt+2*minute,price:100,stage:'WATCH_EARLY'
    });
    for(let i=0;i<=20;i++){
      const at=startAt+i*minute;
      const coins=['AAAUSDT','BBBUSDT'].map(symbol=>({
        symbol,eligible:true,fast_scan_at:at,eligibility_at:at,
        ticker:{price:i>=3?106:100,quote_volume_24h:2_000_000},
        market_wide_light_scan:{evaluated:true,reason:'LIGHT_FEATURES_RANK_ONLY'},
        micro_selected_at:at+10,micro_scan_completed_at:at+20,deep_scan_status:'COMPLETED',
        rejection_reason:'.INCOMPLETE',notification_gate_rejection_reason:'.INCOMPLETE',notification_status:'.INCOMPLETE'
      }));
      await store.appendScanJourneyCycle({
        schema_version:SCAN_JOURNEY_SCHEMA,cycle_id:'RADAR8:USDT:MISS-AUDIT:'+i,cycle_number:i+1,
        radar:'RADAR_8',quote:'USDT',status:'COMPLETE',started_at:at-10,completed_at:at+30,
        source:'TEST_FIXTURE_PUBLIC_TICKER',
        data_policy:{closed_candles_only:true,paper_trading:true,real_order_execution:false},
        counters:{expected_total:2,received_total:2,eligible_total:2},coins
      });
    }
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/radar-missed-movers?cycles=150');
    assert.equal(response.status,200);
    const body=await response.json();
    assert.equal(body.version,'RADAR_MISSED_MOVER_AUDIT_V1');
    assert.equal(Object.keys(body.radar_alert_archive_coverage).length,12);
    assert.equal(body.alert_archive_reads_complete,true);
    assert.equal(body.interpretation.missed_mover_counts_valid,true);
    assert.ok(body.summary.missed_mover_samples_5m>0,'AAA must be reported as a missed sampled mover');
    assert.ok(body.missed_examples.some(row=>row.symbol==='AAAUSDT'&&row.reason==='NO_RADAR_ALERT_BEFORE_OBSERVED_MOVE'));
    assert.ok(body.summary.captured_mover_samples>0,'BBB must count as alerted before its observed crossing');
    assert.equal(body.interpretation.closed_ohlc_validation_for_missed_movers,false);
    assert.equal(body.policy.paper_trading,true);
    assert.equal(body.policy.real_order_execution,false);
  }finally{
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});


test('TEST_FIXTURE: forced Radar 8 scan self-recovers a stopped production worker before scanning',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-radar8-self-recovery-')),store=await new DurableStore({dir}).init();
  let running=false,starts=0,ticks=0,lastCompletedAt=null;
  const radar={
    health:()=>({running,busy:false,last_scan_at:lastCompletedAt,last_scan_completed_at:lastCompletedAt,
      last_scan_duration_ms:lastCompletedAt?10:null,scans:ticks,last_error:null,universe_total:506,
      coverage:{expected_total:506,received_total:506,coverage_ratio:1}}),
    start(){starts++;running=true;},
    async tick(){if(!running)return false;ticks++;lastCompletedAt=Date.now();return true;},
    snapshot(){return{schema_version:'RADAR8_V2',radar:'EARLY_EXPANSION_RADAR',radar_name:'Radar 8 — البرق',
      as_of:new Date().toISOString(),quote:'USDT',
      universe:{expected_total:506,received_total:506,coverage_ratio:1,eligible_total:225},
      candidates:[],meta:{live:true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}};}
  };
  const config={environment:'production',radarControl:{autostart:null},
    auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},
    api:{maxBodyBytes:65536,rateLimitPerMinute:100}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider(),earlyExpansionRadar:radar});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/early-expansion-radar?quote=USDT&limit=100&scan=1');
    assert.equal(response.status,200);
    const body=await response.json();
    assert.equal(starts,1);
    assert.equal(ticks,1);
    assert.equal(body.monitoring.running,true);
    assert.equal(body.scan.requested,true);
    assert.equal(body.scan.completed,true);
    assert.equal(body.meta.live,true);
    assert.equal(body.meta.paper_trading,true);
    assert.equal(body.meta.real_order_execution,false);
  }finally{
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});

test('TEST_FIXTURE: Radar 8 background release scan returns 202 immediately and can be polled to verified completion',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-radar8-background-release-')),store=await new DurableStore({dir}).init();
  let running=true,busy=false,tickCalls=0,completedAt=null,releaseScan,scanPromise=null;
  const scanGate=new Promise(resolve=>{releaseScan=resolve;});
  const radar={
    health:()=>({running,busy,last_scan_at:completedAt,last_scan_completed_at:completedAt,
      last_scan_duration_ms:completedAt?25:null,scans:completedAt?1:0,last_error:null,universe_total:506,
      coverage:{expected_total:506,received_total:506,eligible_total:225,coverage_ratio:1}}),
    start(){running=true;},
    tick(){
      tickCalls++;busy=true;
      scanPromise=scanGate.then(()=>{busy=false;completedAt=Date.now();return true;});
      return scanPromise;
    },
    noteError(){},
    snapshot(){return{schema_version:'RADAR8_V2',radar:'EARLY_EXPANSION_RADAR',radar_name:'Radar 8 — البرق',
      as_of:completedAt?new Date(completedAt).toISOString():null,quote:'USDT',
      universe:{expected_total:506,received_total:506,coverage_ratio:1,eligible_total:225},
      candidates:[],meta:{live:true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}};}
  };
  const config={environment:'production',radarControl:{autostart:null},
    auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},
    api:{maxBodyBytes:65536,rateLimitPerMinute:100}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider(),earlyExpansionRadar:radar});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  try{
    const startedAt=Date.now();
    const startResponse=await fetch(base+'/api/early-expansion-radar?quote=USDT&limit=100&scan=1&background=1');
    assert.ok(Date.now()-startedAt<1000,'background scan enqueue must not wait for the market cycle');
    assert.equal(startResponse.status,202);
    const startBody=await startResponse.json();
    assert.equal(startBody.status,'warming');
    assert.equal(startBody.scan.error,'SCAN_STARTED');
    assert.equal(startBody.scan.completed,false);
    assert.ok(tickCalls<=1,'the background enqueue must never duplicate a scan');

    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(tickCalls,1);
    assert.equal(busy,true);

    const progressResponse=await fetch(base+'/api/early-expansion-radar?quote=USDT&limit=100');
    assert.equal(progressResponse.status,200);
    const progressBody=await progressResponse.json();
    assert.equal(progressBody.scan.completed,false);
    assert.equal(progressBody.monitoring.busy,true);
    assert.equal(tickCalls,1,'polling must not duplicate the active scan');

    releaseScan();
    await scanPromise;
    const finalResponse=await fetch(base+'/api/early-expansion-radar?quote=USDT&limit=100');
    assert.equal(finalResponse.status,200);
    const finalBody=await finalResponse.json();
    assert.equal(finalBody.scan.completed,true);
    assert.equal(finalBody.monitoring.busy,false);
    assert.equal(finalBody.monitoring.last_scan_completed_at,completedAt);
    assert.equal(finalBody.meta.live,true);
    assert.equal(finalBody.meta.paper_trading,true);
    assert.equal(finalBody.meta.real_order_execution,false);
    assert.equal(tickCalls,1);
  }finally{
    releaseScan?.();
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});

test('TEST_FIXTURE: forced Radar 8 scan waits for an already-running cycle instead of returning an empty stale snapshot',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-radar8-await-active-')),store=await new DurableStore({dir}).init();
  let running=true,busy=true,ticks=0,scans=0,lastCompletedAt=Date.now()-10000;
  const radar={
    health:()=>({running,busy,last_scan_at:lastCompletedAt,last_scan_completed_at:lastCompletedAt,
      last_scan_duration_ms:10,scans,last_error:null,universe_total:506,
      coverage:{expected_total:506,received_total:506,coverage_ratio:1}}),
    start(){running=true;},
    async tick(){ticks++;return false;},
    snapshot(){return{schema_version:'RADAR8_V2',radar:'EARLY_EXPANSION_RADAR',radar_name:'Radar 8 — البرق',
      as_of:new Date().toISOString(),quote:'USDT',
      universe:{expected_total:506,received_total:506,coverage_ratio:1,eligible_total:225},
      candidates:[],meta:{live:true,paper_trading:true,real_order_execution:false,confidence_score:'UNKNOWN'}};}
  };
  setTimeout(()=>{busy=false;scans++;lastCompletedAt=Date.now();},30);
  const config={environment:'production',radarControl:{autostart:null},earlyExpansionRadar:{scanTimeoutMs:1500},
    auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},
    api:{maxBodyBytes:65536,rateLimitPerMinute:100}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider(),earlyExpansionRadar:radar});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/early-expansion-radar?quote=USDT&limit=100&scan=1');
    assert.equal(response.status,200);
    const body=await response.json();
    assert.equal(ticks,0,'must coalesce with the already-running background scan');
    assert.equal(body.monitoring.busy,false);
    assert.equal(body.monitoring.scans,1);
    assert.equal(body.scan.requested,true);
    assert.equal(body.scan.completed,true);
    assert.equal(body.meta.live,true);
  }finally{
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});

test('TEST_FIXTURE: a stopped Radar 8 in staging fails closed unless live workers were explicitly opted in',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-radar8-staging-guard-')),store=await new DurableStore({dir}).init();
  let starts=0,ticks=0;
  const radar={
    health:()=>({running:false,busy:false,last_scan_at:null,last_scan_completed_at:null,last_error:null}),
    start(){starts++;},
    async tick(){ticks++;return false;},
    snapshot(){return{schema_version:'RADAR8_V2',radar:'EARLY_EXPANSION_RADAR',candidates:[],meta:{live:false}};}
  };
  const config={environment:'staging',radarControl:{autostart:null},
    auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},
    api:{maxBodyBytes:65536,rateLimitPerMinute:100}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider(),earlyExpansionRadar:radar});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/early-expansion-radar?quote=USDT&limit=100&scan=1');
    assert.equal(response.status,503);
    const body=await response.json();
    assert.equal(body.error,'RADAR8_AUTOSTART_DISABLED_IN_STAGING');
    assert.equal(starts,0);
    assert.equal(ticks,0);
    assert.equal(body.meta.paper_trading,true);
    assert.equal(body.meta.real_order_execution,false);
  }finally{
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});

test('diagnostic deployment status remains reachable when the market API request budget is exhausted',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-api-diagnostic-budget-'));
  const store=await new DurableStore({dir}).init();
  const config={auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},api:{maxBodyBytes:65536,rateLimitPerMinute:1}};
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'LIVE'}})};
  const server=createApiServer({config,store,monitor,pushProvider:new NoopPushProvider()});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  try{
    const first=await fetch(base+'/api/unrecognized-market-route');
    assert.equal(first.status,404);
    const limited=await fetch(base+'/api/unrecognized-market-route');
    assert.equal(limited.status,429);
    const status=await fetch(base+'/api/deployment-info');
    assert.equal(status.status,200);
    const body=await status.json();
    assert.equal(body.build_version,'Build 224');
    assert.equal(body.real_order_execution,false);
    assert.equal(body.push.provider,'none');
  }finally{
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});
