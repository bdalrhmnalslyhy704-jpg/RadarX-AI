import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {RestClient,RestRateLimitError,retryAfterMs,estimateBinanceRequestWeight,sharedResponseCacheTtlMs,sharedResponseCacheExpiresAt,assertSharedBudgetWaitBound,calculateSharedBudgetWait} from '../market/binance-rest.mjs';
import {CONFIG} from '../config.mjs';


test('TEST_FIXTURE: stalled response JSON body is bounded and fails over to the next official mirror',async()=>{
  const calls=[];
  const client=new RestClient({
    baseUrls:['https://body-stall-primary.test','https://body-stall-backup.test'],
    timeoutMs:35,minIntervalMs:0,maxRequestsPerMinute:100,
    fetchImpl:async url=>{
      const host=new URL(url).host;calls.push(host);
      if(host==='body-stall-primary.test')
        return {status:200,ok:true,headers:new Map(),json:()=>new Promise(()=>{})};
      return {status:200,ok:true,headers:new Map(),json:async()=>({source:'BACKUP_FRESH'})};
    }
  });
  const result=await client.request('/api/v3/ticker/24hr',{symbol:'BODYSTALLUSDT'});
  assert.deepEqual(calls,['body-stall-primary.test','body-stall-backup.test']);
  assert.deepEqual(result.data,{source:'BACKUP_FRESH'});
  assert.equal(client.health().last_request_phase,'COMPLETE');
  assert.equal(client.health().state,'LIVE');
});

test('TEST_FIXTURE: configured REST timeouts cannot hold a live scan for a minute',()=>{
  const client=new RestClient({baseUrls:['https://bounded-timeout.test'],timeoutMs:60_000});
  assert.equal(client.timeoutMs,9_000,'one REST host attempt must be bounded to nine seconds');
  const shortClient=new RestClient({baseUrls:['https://short-timeout.test'],timeoutMs:25});
  assert.equal(shortClient.timeoutMs,25,'smaller caller-defined timeouts remain effective');
});


test('TEST_FIXTURE: unqualified exchangeInfo requests are restricted to active Spot symbols',async()=>{
  let captured=null;
  const client=new RestClient({
    baseUrls:['https://spot-exchange-info.test'],
    minIntervalMs:0,
    fetchImpl:async url=>{
      captured=new URL(url);
      return {status:200,ok:true,headers:new Map(),json:async()=>({symbols:[]})};
    }
  });
  await client.request('/api/v3/exchangeInfo');
  assert.equal(captured.pathname,'/api/v3/exchangeInfo');
  assert.equal(captured.searchParams.get('permissions'),'SPOT');
  assert.equal(captured.searchParams.get('symbolStatus'),'TRADING');
  const health=client.health();
  assert.equal(health.last_request_phase,'COMPLETE');
  assert.equal(health.last_request_http_status,200);
  assert.equal(health.last_request_path,'/api/v3/exchangeInfo');
});

test('TEST_FIXTURE: explicit exchangeInfo filters remain caller-controlled',async()=>{
  let captured=null;
  const client=new RestClient({
    baseUrls:['https://spot-exchange-info-explicit.test'],
    minIntervalMs:0,
    fetchImpl:async url=>{
      captured=new URL(url);
      return {status:200,ok:true,headers:new Map(),json:async()=>({symbols:[]})};
    }
  });
  await client.request('/api/v3/exchangeInfo',{permissions:'MARGIN'});
  assert.equal(captured.searchParams.get('permissions'),'MARGIN');
  assert.equal(captured.searchParams.has('symbolStatus'),false);
});

test('TEST_FIXTURE: each REST client keeps its independent conservative request cap',async()=>{
  const client=new RestClient({baseUrls:['https://rest-default-budget.test'],fetchImpl:async()=>({status:200,ok:true,headers:new Map(),json:async()=>({})})});
  assert.equal(client.maxRequestsPerMinute,240);
  assert.equal(CONFIG.rest.maxRequestsPerMinute,240);
  const preMove=new RestClient({baseUrls:['https://rest-pre-move-class.test'],requestClass:'PRE_MOVE'});
  assert.equal(preMove.health().request_class,'PRE_MOVE');
  assert.equal(client.health().request_class,'GENERAL');
});

test('TEST_FIXTURE: REST weight estimator is conservative for shared market-data endpoints',()=>{
  assert.equal(estimateBinanceRequestWeight('/api/v3/aggTrades',{symbol:'BTCUSDT',limit:1000}),4);
  assert.equal(estimateBinanceRequestWeight('/api/v3/ticker/24hr',{}),80);
  assert.equal(estimateBinanceRequestWeight('/api/v3/ticker/24hr',{symbol:'BTCUSDT'}),2);
  assert.equal(estimateBinanceRequestWeight('/api/v3/ticker/24hr',{symbols:'["BTCUSDT","ETHUSDT"]'}),2);
  assert.equal(estimateBinanceRequestWeight('/api/v3/klines',{symbol:'BTCUSDT',interval:'1m',limit:180}),2);
  assert.equal(estimateBinanceRequestWeight('/api/v3/klines',{symbol:'BTCUSDT',interval:'1m',limit:1000}),5);
  assert.equal(estimateBinanceRequestWeight('/api/v3/ticker/bookTicker',{}),4);
  assert.equal(estimateBinanceRequestWeight('/api/v3/ticker/bookTicker',{symbol:'BTCUSDT'}),2);
  assert.equal(estimateBinanceRequestWeight('/api/v3/depth',{symbol:'BTCUSDT',limit:100}),5);
  assert.equal(estimateBinanceRequestWeight('/api/v3/depth',{symbol:'BTCUSDT',limit:500}),25);
});

test('TEST_FIXTURE: discovery requests retain reserved slots when general radar traffic is saturated',()=>{
  const now=10_000_000;
  const general=Array.from({length:540},(_,i)=>({at:now-1000+i,weight:5,discovery:false}));
  const ordinary=calculateSharedBudgetWait('/api/v3/klines',{symbol:'BTCUSDT',interval:'15m'},general,now);
  const discovery=calculateSharedBudgetWait('/api/v3/ticker/24hr',{},general,now);
  assert.ok(ordinary.waitMs>0,'ordinary candle requests must preserve discovery capacity');
  assert.equal(discovery.discovery,true);
  assert.equal(discovery.waitMs,0,'full-market discovery may use the reserved request slots');
});

test('TEST_FIXTURE: discovery weight reserve cannot exceed Binance global request weight',()=>{
  const now=10_000_000;
  const general=Array.from({length:100},(_,i)=>({at:now-1000+i,weight:35,discovery:false}));
  const ordinary=calculateSharedBudgetWait('/api/v3/klines',{symbol:'BTCUSDT',interval:'15m'},general,now);
  const discovery=calculateSharedBudgetWait('/api/v3/ticker/24hr',{},general,now);
  assert.ok(ordinary.waitMs>0,'ordinary traffic cannot use reserved discovery weight');
  assert.equal(discovery.waitMs,0,'discovery may use reserve below total global weight');
  const globalNearLimit=[...general,{at:now-10,weight:490,discovery:true}];
  assert.ok(calculateSharedBudgetWait('/api/v3/ticker/24hr',{},globalNearLimit,now).waitMs>0,
    'discovery waits when it would exceed the global request-weight ceiling');
});

test('TEST_FIXTURE: discovery reserve cannot exceed Binance global request count',()=>{
  const now=10_000_000;
  const entries=Array.from({length:600},(_,i)=>({at:now-1000+i,weight:1,discovery:i>=540}));
  assert.ok(calculateSharedBudgetWait('/api/v3/exchangeInfo',{},entries,now).waitMs>0,
    'priority discovery remains under the overall 600 requests/minute ceiling');
});


test('TEST_FIXTURE: Pre-Move discovery has a protected slot inside the existing global Binance ceiling',()=>{
  const now=10_000_000;
  const crowdedDiscovery=Array.from({length:596},(_,i)=>({at:now-1000+i,weight:1,discovery:true}));
  const ordinary=calculateSharedBudgetWait('/api/v3/ticker/24hr',{},crowdedDiscovery,now);
  const preMove=calculateSharedBudgetWait('/api/v3/ticker/24hr',{},crowdedDiscovery,now,'PRE_MOVE');
  assert.ok(ordinary.waitMs>0,'ordinary discovery cannot consume the Pre-Move request reserve');
  assert.equal(preMove.preMoveDiscovery,true);
  assert.equal(preMove.waitMs,0,'Pre-Move can use its protected discovery slot');

  const weightCrowded=Array.from({length:150},(_,i)=>({at:now-1000+i,weight:25,discovery:true}));
  const ordinaryWeight=calculateSharedBudgetWait('/api/v3/ticker/24hr',{},weightCrowded,now);
  const preMoveWeight=calculateSharedBudgetWait('/api/v3/ticker/24hr',{},weightCrowded,now,'PRE_MOVE');
  assert.ok(ordinaryWeight.waitMs>0,'ordinary discovery cannot consume the Pre-Move weight reserve');
  assert.equal(preMoveWeight.waitMs,0,'Pre-Move can use reserved weight without breaching 4,000');

  const globallyFull=Array.from({length:600},(_,i)=>({at:now-1000+i,weight:1,discovery:true}));
  assert.ok(calculateSharedBudgetWait('/api/v3/ticker/24hr',{},globallyFull,now,'PRE_MOVE').waitMs>0,
    'Pre-Move remains bound by the absolute global request ceiling');
  const globalWeightFull=[...Array.from({length:100},(_,i)=>({at:now-1000+i,weight:39,discovery:true})),
    {at:now-10,weight:100,discovery:true}];
  assert.ok(calculateSharedBudgetWait('/api/v3/ticker/24hr',{},globalWeightFull,now,'PRE_MOVE').waitMs>0,
    'Pre-Move remains bound by the absolute global weight ceiling');
});

test('TEST_FIXTURE: only full-market Pre-Move discovery requests receive the protected class',()=>{
  const now=10_000_000;
  const crowdedDiscovery=Array.from({length:596},(_,i)=>({at:now-1000+i,weight:1,discovery:true}));
  const oneSymbol=calculateSharedBudgetWait('/api/v3/ticker/24hr',{symbol:'BTCUSDT'},crowdedDiscovery,now,'PRE_MOVE');
  assert.equal(oneSymbol.preMoveDiscovery,false);
  assert.ok(oneSymbol.waitMs>0,'symbol-scoped requests cannot use the Pre-Move discovery reserve');
});

test('TEST_FIXTURE: crowded shared request budget defers long waits instead of pinning scans',()=>{
  assert.equal(assertSharedBudgetWaitBound(0),0);
  assert.equal(assertSharedBudgetWaitBound(2500),2500);
  assert.throws(()=>assertSharedBudgetWaitBound(2501),error=>error instanceof RestRateLimitError&&error.retryMs===2501);
});

test('TEST_FIXTURE: concurrent distinct REST requests reserve the shared budget serially and record exchange usage',async()=>{
  const starts=[];let calls=0;
  const fetchImpl=async()=>{
    starts.push(Date.now());const n=++calls;
    return {status:200,ok:true,headers:new Map([['x-mbx-used-weight-1m',String(100+n)]]),json:async()=>({n})};
  };
  const client=new RestClient({baseUrls:['https://weighted-queue.test'],fetchImpl,timeoutMs:300,minIntervalMs:0,maxRequestsPerMinute:100});
  const results=await Promise.all(['QUEUEAUSDT','QUEUEBUSDT','QUEUECUSDT'].map(symbol=>
    client.request('/api/v3/ticker/24hr',{symbol})
  ));
  assert.equal(results.length,3);assert.equal(calls,3);
  assert.ok(starts[1]-starts[0]>=90,JSON.stringify(starts));
  assert.ok(starts[2]-starts[1]>=90,JSON.stringify(starts));
  const health=client.health();
  assert.equal(health.binance_reported_used_weight_1m,103);
  assert.equal(health.shared_max_requests_per_minute,600);
  assert.equal(health.shared_max_weight_per_minute,4000);
  assert.ok(Number(health.shared_estimated_weight_last_minute)>=6);
});

test('TEST_FIXTURE: Kline cache uses interval-aware bounded TTLs while depth stays short-lived',()=>{
  assert.equal(sharedResponseCacheTtlMs('/api/v3/klines',{interval:'1m'}),12_000);
  assert.equal(sharedResponseCacheTtlMs('/api/v3/klines',{interval:'5m'}),20_000);
  assert.equal(sharedResponseCacheTtlMs('/api/v3/klines',{interval:'15m'}),30_000);
  assert.equal(sharedResponseCacheTtlMs('/api/v3/klines',{interval:'1h'}),45_000);
  assert.equal(sharedResponseCacheTtlMs('/api/v3/klines',{interval:'4h'}),45_000);
  assert.equal(sharedResponseCacheTtlMs('/api/v3/klines',{interval:'unknown'}),5_000);
  assert.equal(sharedResponseCacheTtlMs('/api/v3/depth',{symbol:'BTCUSDT'}),700);
  assert.equal(sharedResponseCacheTtlMs('/api/v3/exchangeInfo'),300_000);
});

test('TEST_FIXTURE: open Kline cache entries expire before the candle can be mistaken for closed',()=>{
  const receivedAt=1_800_000_000_000;
  const openCandleCloseTime=receivedAt+5_000;
  const openKline=[receivedAt-60_000,'100','101','99','100','1000',openCandleCloseTime,100000,10,500,50000,'0'];
  const openSnapshot={receivedAt,data:[openKline]};
  const expiresBeforeClose=sharedResponseCacheExpiresAt(
    '/api/v3/klines',{interval:'1m'},openSnapshot,receivedAt
  );
  assert.equal(expiresBeforeClose,openCandleCloseTime);
  assert.ok(expiresBeforeClose<receivedAt+12_000,'open candle must shorten the nominal 1m cache TTL');

  const closedSnapshot={receivedAt,data:[[receivedAt-60_000,'100','101','99','100','1000',receivedAt-1,100000,10,500,50000,'0']]};
  assert.equal(sharedResponseCacheExpiresAt(
    '/api/v3/klines',{interval:'1m'},closedSnapshot,receivedAt
  ),receivedAt+12_000,'already-closed candles may use the interval TTL');
});


test('TEST_FIXTURE: a stalled shared market-data response cannot block another radar forever',()=>{
  const moduleUrl=new URL('../market/binance-rest.mjs',import.meta.url).href;
  const script=`
    import assert from 'node:assert/strict';
    const {RestClient}=await import(${JSON.stringify(moduleUrl)});
    let firstStarted=false,secondCalls=0;
    const first=new RestClient({
      baseUrls:['https://shared-stalled-ticker.test'],timeoutMs:40,minIntervalMs:0,maxRequestsPerMinute:100,
      fetchImpl:async()=>{
        firstStarted=true;
        return {status:200,ok:true,headers:new Map(),json:()=>new Promise(()=>{})};
      }
    });
    const second=new RestClient({
      baseUrls:['https://shared-stalled-ticker.test'],timeoutMs:40,minIntervalMs:0,maxRequestsPerMinute:100,
      fetchImpl:async()=>{
        secondCalls++;
        return {status:200,ok:true,headers:new Map(),json:async()=>({symbols:['BTCUSDT'],source:'RECOVERED_FRESH_REQUEST'})};
      }
    });
    const stale=first.request('/api/v3/ticker/24hr',{symbol:'SHAREDSTALLUSDT'});
    const staleSettled=stale.then(()=>null,error=>error);
    const staleError=await staleSettled;
    assert.equal(staleError?.name,'RestTimeoutError','the original stalled owner must finish with a bounded timeout');
    for(let attempt=0;attempt<200&&!firstStarted;attempt++)await new Promise(resolve=>setTimeout(resolve,2));
    assert.equal(firstStarted,true,'first radar must own the initial in-flight request');
    const recovered=await second.request('/api/v3/ticker/24hr',{symbol:'SHAREDSTALLUSDT'});
    assert.equal(secondCalls,1,'the waiting radar should issue a fresh request after the bounded coalescing wait');
    assert.deepEqual(recovered.data,{symbols:['BTCUSDT'],source:'RECOVERED_FRESH_REQUEST'});
    assert.equal(second.health().last_request_phase,'COMPLETE');
    assert.equal(second.health().state,'LIVE');
  `;
  const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:5000});
  assert.equal(result.status,0,result.stdout+'\\n'+result.stderr);
});

test('TEST_FIXTURE: scan abort while joining a shared request removes the wait immediately',()=>{
  const moduleUrl=new URL('../market/binance-rest.mjs',import.meta.url).href;
  const script=`
    import assert from 'node:assert/strict';
    const {RestClient}=await import(${JSON.stringify(moduleUrl)});
    let firstStarted=false,secondCalls=0;
    const first=new RestClient({
      baseUrls:['https://shared-aborted-ticker.test'],timeoutMs:500,minIntervalMs:0,maxRequestsPerMinute:100,
      fetchImpl:async()=>{
        firstStarted=true;
        return {status:200,ok:true,headers:new Map(),json:()=>new Promise(()=>{})};
      }
    });
    const second=new RestClient({
      baseUrls:['https://shared-aborted-ticker.test'],timeoutMs:500,minIntervalMs:0,maxRequestsPerMinute:100,
      fetchImpl:async()=>{
        secondCalls++;
        return {status:200,ok:true,headers:new Map(),json:async()=>({ok:true})};
      }
    });
    const stale=first.request('/api/v3/ticker/24hr',{symbol:'SHAREDABORTUSDT'});
    const staleSettled=stale.then(()=>null,error=>error);
    const staleError=await staleSettled;
    assert.equal(staleError?.name,'RestTimeoutError','the original stalled owner must eventually release its bounded request');
    for(let attempt=0;attempt<200&&!firstStarted;attempt++)await new Promise(resolve=>setTimeout(resolve,2));
    assert.equal(firstStarted,true,'first radar must own the shared in-flight request');
    const controller=new AbortController();
    second.requestAbortSignal=controller.signal;
    const startedAt=Date.now();
    const pending=second.request('/api/v3/ticker/24hr',{symbol:'SHAREDABORTUSDT'});
    controller.abort();
    await assert.rejects(pending,error=>error?.name==='ScanDeadlineError');
    assert.ok(Date.now()-startedAt<150,'cancelled radar must not remain attached to the stale shared request');
    assert.equal(secondCalls,0,'aborted waiter must not launch a replacement request');
    void stale.catch(()=>{});
  `;
  const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:5000});
  assert.equal(result.status,0,result.stdout+'\\n'+result.stderr);
});

test('TEST_FIXTURE: whole-scan abort interrupts a shared Binance cooldown wait',async()=>{
  const cooldownClient=new RestClient({
    baseUrls:['https://shared-cooldown-setter.test'],
    fetchImpl:async()=>({status:429,ok:false,headers:new Map([['retry-after','0.5']]),json:async()=>({})}),
    timeoutMs:100,minIntervalMs:0,maxRequestsPerMinute:100
  });
  await assert.rejects(
    ()=>cooldownClient.request('/api/v3/klines',{symbol:'COOLDOWNSETTERUSDT',interval:'1m'}),
    error=>error instanceof RestRateLimitError
  );
  let calls=0;
  const client=new RestClient({
    baseUrls:['https://shared-cooldown-waiter.test'],
    fetchImpl:async()=>{calls++;return{status:200,ok:true,headers:new Map(),json:async()=>({ok:true})};},
    timeoutMs:1000,minIntervalMs:0,maxRequestsPerMinute:100
  });
  const controller=new AbortController();
  client.requestAbortSignal=controller.signal;
  const startedAt=Date.now();
  const pending=client.request('/api/v3/klines',{symbol:'COOLDOWNWAITERUSDT',interval:'1m'});
  setTimeout(()=>controller.abort(),25);
  await assert.rejects(
    pending,
    error=>error?.name==='ScanDeadlineError'&&/MULTI_ANALYST_SCAN_DEADLINE_EXCEEDED/.test(error.message)
  );
  assert.ok(Date.now()-startedAt<180,'a cancelled scan must not sleep out the remaining exchange cooldown');
  assert.equal(calls,0,'an aborted scan must not send REST after leaving the cooldown wait');
  assert.match(client.health().last_error,/MULTI_ANALYST_SCAN_DEADLINE_EXCEEDED/);
});


test('TEST_FIXTURE: Binance HTTP 451 is terminal and never rotates across official mirrors',async()=>{
  const {RestClient:RestrictedRestClient}=await import('../market/binance-rest.mjs?terminal-451-host-test');
  const calls=[];
  const client=new RestrictedRestClient({
    baseUrls:['https://data-api.binance.vision','https://api-gcp.binance.com','https://api.binance.com'],
    timeoutMs:200,minIntervalMs:0,maxRequestsPerMinute:100,
    fetchImpl:async url=>{
      calls.push(new URL(url).host);
      return{
        status:451,ok:false,headers:new Map(),
        clone(){return{text:async()=> 'Service unavailable from a restricted location according to Binance eligibility terms'}},
        text:async()=> 'Service unavailable from a restricted location'
      };
    }
  });
  await assert.rejects(
    client.request('/api/v3/ticker/24hr',{symbol:'REGIONBLOCKEDUSDT'}),
    error=>{
      assert.equal(error?.name,'RestRegionRestrictedError');
      assert.equal(error?.status,451);
      assert.match(error.message,/BINANCE_REGION_RESTRICTED/);
      assert.ok(error.message.includes('host=data-api.binance.vision'));
      assert.equal(error.message.includes('attempts=['),false);
      return true;
    }
  );
  assert.deepEqual(calls,['data-api.binance.vision']);
  assert.equal(client.health().state,'REGION_RESTRICTED');
});

test('TEST_FIXTURE: HTTP 429 records rate limit and retry-after without spamming fallback',async()=>{
  let calls=0;
  const fetchImpl=async()=>{calls++;return{status:429,headers:new Map([['retry-after','0.001']]),ok:false,json:async()=>({})};};
  const c=new RestClient({baseUrls:['https://a.test','https://b.test'],fetchImpl,timeoutMs:100,minIntervalMs:0,maxRequestsPerMinute:100});
  await assert.rejects(()=>c.request('/api/v3/klines',{symbol:'BTCUSDT',interval:'15m'}),e=>e instanceof RestRateLimitError);
  assert.equal(calls,1);assert.equal(c.health().state,'RATE_LIMITED');assert.ok(c.health().rate_limited_until>Date.now()-1);
});

test('TEST_FIXTURE: retry-after header is parsed in milliseconds',()=>{
  const h=new Map([['retry-after','2']]);assert.equal(retryAfterMs(h),2000);
});


test('TEST_FIXTURE: Binance kline timestamps are milliseconds; seconds are rejected clearly',async()=>{
  const fetchImpl=async()=>({status:200,ok:true,headers:new Map(),json:async()=>[
    [1700000000,'100','101','99','100','1000',1700000899,100000,10,500,50000,'0']
  ]});
  const client=new RestClient({baseUrls:['https://test.binance'],fetchImpl,timeoutMs:100,minIntervalMs:0,maxRequestsPerMinute:100});
  await assert.rejects(()=>client.klines('BTCUSDT','15m'),/openTime_TIMESTAMP_UNIT_SECONDS/);
});

test('TEST_FIXTURE: Binance millisecond kline timestamps normalize and current open candle stays open',async()=>{
  const now=Date.now();
  // Use the current 15-minute bucket; subtracting 5s made this flaky at interval boundaries.
  const open=Math.floor(now/900000)*900000;
  const fetchImpl=async()=>({status:200,ok:true,headers:new Map(),json:async()=>[
    [open,'100','101','99','100','1000',open+899999,100000,10,500,50000,'0']
  ]});
  const client=new RestClient({baseUrls:['https://test.binance'],fetchImpl,timeoutMs:100,minIntervalMs:0,maxRequestsPerMinute:100});
  const result=await client.klines('BTCUSDT','15m');
  assert.equal(result.candles[0].openTime,open);
  assert.equal(result.candles[0].closeTime,open+899999);
  assert.equal(result.candles[0].closed,false);
  assert.equal(result.candles[0].source,'BINANCE_PUBLIC_REST');
  assert.ok(Number.isFinite(result.candles[0].receivedAt));
  assert.ok(Number.isFinite(result.candles[0].ageMs));
  assert.equal(result.candles[0].eventTime,null);
  assert.equal(result.candles[0].transportLatencyMs,null);
});


test('TEST_FIXTURE: shared RestClient coalesces identical in-flight public requests',async()=>{
  let calls=0;
  const fetchImpl=async()=>{calls++;await new Promise(r=>setTimeout(r,25));return{status:200,ok:true,headers:new Map(),json:async()=>({ok:true})};};
  const a=new RestClient({baseUrls:['https://shared.test'],fetchImpl,timeoutMs:200,minIntervalMs:0,maxRequestsPerMinute:100});
  const b=new RestClient({baseUrls:['https://shared.test'],fetchImpl,timeoutMs:200,minIntervalMs:0,maxRequestsPerMinute:100});
  const [ra,rb]=await Promise.all([
    a.request('/api/v3/ticker/24hr',{symbol:'COALESCEUSDT'}),
    b.request('/api/v3/ticker/24hr',{symbol:'COALESCEUSDT'})
  ]);
  assert.equal(calls,1);
  assert.deepEqual(ra.data,{ok:true});
  assert.deepEqual(rb.data,{ok:true});
});

test('TEST_FIXTURE: short market-data cache reuses fresh identical requests',async()=>{
  let calls=0;
  const fetchImpl=async()=>{calls++;return{status:200,ok:true,headers:new Map(),json:async()=>({call:calls})};};
  const client=new RestClient({baseUrls:['https://cache.test'],fetchImpl,timeoutMs:200,minIntervalMs:0,maxRequestsPerMinute:100});
  const first=await client.request('/api/v3/ticker/24hr',{symbol:'CACHEUSDT'});
  const second=await client.request('/api/v3/ticker/24hr',{symbol:'CACHEUSDT'});
  assert.equal(calls,1);
  assert.deepEqual(first.data,second.data);
});


test('TEST_FIXTURE: a very short Kline response cache reduces duplicate calls without promoting open candles',async()=>{
  const now=Date.now(),step=5*60_000,currentOpen=Math.floor(now/step)*step,previousOpen=currentOpen-step;
  let calls=0;
  const raw=[
    [previousOpen,'100','101','99','100','1000',previousOpen+step-1,100000,10,500,50000,'0'],
    [currentOpen,'100','101','99','100','1000',currentOpen+step-1,100000,10,500,50000,'0']
  ];
  const client=new RestClient({
    baseUrls:['https://kline-cache.test'],timeoutMs:200,minIntervalMs:0,maxRequestsPerMinute:100,
    fetchImpl:async()=>{calls++;return{status:200,ok:true,headers:new Map(),json:async()=>raw};}
  });
  const first=await client.klines('CACHEKLINEUSDT','5m',{limit:96});
  const second=await client.klines('CACHEKLINEUSDT','5m',{limit:96});
  assert.equal(calls,1,'identical public Kline requests within the short cache window are reused');
  assert.equal(first.candles.length,2);
  assert.equal(second.candles[0].closed,true,'completed candles remain available from the shared cache');
  assert.equal(second.candles[1].closed,false,'a cached in-progress candle remains open and downstream gates must reject it');
});

test('TEST_FIXTURE: shared REST cache prunes expired rotating-symbol payloads instead of retaining them indefinitely',async()=>{
  let calls=0;
  const fetchImpl=async url=>{
    calls++;
    return{status:200,ok:true,headers:new Map(),json:async()=>({url,call:calls})};
  };
  const client=new RestClient({baseUrls:['https://cache-retention.test'],fetchImpl,timeoutMs:200,minIntervalMs:0,maxRequestsPerMinute:100});
  for(let i=0;i<20;i++){
    await client.request('/api/v3/ticker/24hr',{symbol:`ROTATE${String(i).padStart(2,'0')}USDT`});
  }
  // Pruning is deliberately bounded to a one-second cadence, not synchronous
  // with every cache insertion. Let that cadence run, then trigger one request
  // so the assertion observes the post-prune state rather than an in-between tail.
  await new Promise(resolve=>setTimeout(resolve,1100));
  await client.request('/api/v3/ticker/24hr',{symbol:'ROTATE_FINAL_USDT'});
  const health=client.health();
  assert.equal(calls,21,'each distinct symbol should be requested once');
  assert.ok(health.shared_cache_entries<=12,
    `expired symbol payloads must be pruned after the bounded cleanup interval; current entries=${health.shared_cache_entries}`);
});


test('TEST_FIXTURE: full-market batch ticker snapshot is multiplexed across radar REST clients',async()=>{
  let calls=0;
  const makeFetch=label=>async url=>{
    calls++;
    assert.ok(url.endsWith('/api/v3/ticker/24hr'));
    return {status:200,ok:true,headers:new Map(),json:async()=>[{symbol:label+'USDT',lastPrice:'1',quoteVolume:'1000'}]};
  };
  const a=new RestClient({baseUrls:['https://ticker-primary.test','https://ticker-fallback.test'],fetchImpl:makeFetch('A'),timeoutMs:200,minIntervalMs:0,maxRequestsPerMinute:100});
  const b=new RestClient({baseUrls:['https://data-api.binance.vision','https://ticker-fallback.test'],fetchImpl:makeFetch('B'),timeoutMs:200,minIntervalMs:0,maxRequestsPerMinute:100});
  const [first,second]=await Promise.all([
    a.request('/api/v3/ticker/24hr'),
    b.request('/api/v3/ticker/24hr')
  ]);
  assert.equal(calls,1,'all radar clients should share one all-symbol ticker REST request');
  assert.deepEqual(second.data,first.data);
});


test('TEST_FIXTURE: regional HTTP 451 diagnostics preserve the first restricted host and stop',async()=>{
  const {RestClient:RestrictedRestClient}=await import('../market/binance-rest.mjs?terminal-451-diagnostic-test');
  const hosts=['https://restricted-a.test','https://restricted-b.test'];
  const seen=[];
  const client=new RestrictedRestClient({
    baseUrls:hosts,
    minIntervalMs:0,
    maxRequestsPerMinute:100,
    fetchImpl:async url=>{
      const host=new URL(url).host;
      seen.push(host);
      return {
        status:451,ok:false,headers:new Map(),
        clone:()=>({text:async()=>JSON.stringify({
          code:0,msg:"Service unavailable from a restricted location according to Binance Eligibility"
        })})
      };
    }
  });
  await assert.rejects(
    ()=>client.request('/api/v3/exchangeInfo'),
    error=>{
      assert.equal(error.name,'RestRegionRestrictedError');
      assert.equal(error.status,451);
      assert.ok(error.message.includes('HTTP_451 path=/api/v3/exchangeInfo host=restricted-a.test'));
      assert.match(error.message,/Service unavailable from a restricted location/);
      assert.equal(error.message.includes('attempts=['),false);
      return true;
    }
  );
  assert.deepEqual(seen,['restricted-a.test']);
  assert.equal(client.health().state,'REGION_RESTRICTED');
});

test('HTTP 451 aborts in-flight requests owned by other radar clients before they can rotate',async()=>{
  const {RestClient:RestrictedRestClient}=await import('../market/binance-rest.mjs?process-wide-451-inflight-test');
  let slowCalls=0,restrictedCalls=0,slowStartedResolve;
  const slowStarted=new Promise(resolve=>{slowStartedResolve=resolve;});
  const slowClient=new RestrictedRestClient({
    baseUrls:['https://slow-first.test','https://slow-fallback.test'],
    minIntervalMs:0,maxRequestsPerMinute:100,
    fetchImpl:(_url,{signal})=>{
      slowCalls++;slowStartedResolve();
      return new Promise((resolve,reject)=>{
        signal.addEventListener('abort',()=>reject(new Error('This operation was aborted')),{once:true});
      });
    }
  });
  const restrictedClient=new RestrictedRestClient({
    baseUrls:['https://data-api.binance.vision','https://api-gcp.binance.com'],
    minIntervalMs:0,maxRequestsPerMinute:100,
    fetchImpl:async()=>{
      restrictedCalls++;
      return {status:451,ok:false,headers:new Map(),
        clone:()=>({text:async()=>'Service unavailable from a restricted location'})};
    }
  });
  const pending=slowClient.request('/api/v3/klines',{symbol:'SLOWUSDT',interval:'15m'});
  await slowStarted;
  await assert.rejects(
    restrictedClient.request('/api/v3/exchangeInfo'),
    error=>error.name==='RestRegionRestrictedError'&&error.status===451
  );
  await assert.rejects(pending,error=>error.name==='RestRegionRestrictedError'&&error.status===451);
  assert.equal(slowCalls,1,'the in-flight request must be aborted instead of rotating to its fallback host');
  assert.equal(restrictedCalls,1,'the restricted request must stop at its first host');
  assert.equal(slowClient.health().region_restricted,true);
  assert.equal(slowClient.health().state,'REGION_RESTRICTED');
});

test('HTTP 451 latches a process-wide REST circuit across clients and blocks cached payloads',async()=>{
  const {RestClient:RestrictedRestClient}=await import('../market/binance-rest.mjs?process-wide-451-circuit-test');
  let cachedFetches=0,blockedFetches=0;
  const cachedClient=new RestrictedRestClient({
    baseUrls:['https://cache-before-restriction.test'],
    minIntervalMs:0,maxRequestsPerMinute:100,
    fetchImpl:async()=>{cachedFetches++;return{
      status:200,ok:true,headers:new Map(),json:async()=>({market:'cached-before-451'})
    };}
  });
  const blockedClient=new RestrictedRestClient({
    baseUrls:['https://data-api.binance.vision','https://api-gcp.binance.com'],
    minIntervalMs:0,maxRequestsPerMinute:100,
    fetchImpl:async url=>{blockedFetches++;return{
      status:451,ok:false,headers:new Map(),
      clone:()=>({text:async()=>'Service unavailable from a restricted location'})
    };}
  });
  await cachedClient.request('/api/v3/ticker/24hr',{symbol:'CACHEDUSDT'});
  assert.equal(cachedFetches,1);
  await assert.rejects(
    blockedClient.request('/api/v3/ticker/24hr',{symbol:'BLOCKEDUSDT'}),
    error=>error.name==='RestRegionRestrictedError'&&error.status===451
  );
  await assert.rejects(
    cachedClient.request('/api/v3/ticker/24hr',{symbol:'CACHEDUSDT'}),
    error=>error.name==='RestRegionRestrictedError'&&error.status===451
  );
  const health=cachedClient.health();
  assert.equal(blockedFetches,1,'the first 451 must stop before a second Binance hostname');
  assert.equal(cachedFetches,1,'a previously cached response must not be served after the regional block');
  assert.equal(health.region_restricted,true);
  assert.equal(health.state,'REGION_RESTRICTED');
  assert.ok(Number.isFinite(health.region_restricted_at));
});

test('TEST_FIXTURE: REST timeout errors identify the timed-out endpoint and fallback host',async()=>{
  let attempts=0;
  const baseUrls=['https://timeout-a.test','https://timeout-b.test'];
  const fetchImpl=(_url,{signal})=>new Promise((resolve,reject)=>{
    attempts++;
    if(signal.aborted){reject(new Error('This operation was aborted'));return;}
    signal.addEventListener('abort',()=>reject(new Error('This operation was aborted')),{once:true});
  });
  const client=new RestClient({
    baseUrls,fetchImpl,timeoutMs:5,minIntervalMs:0,maxRequestsPerMinute:100
  });
  await assert.rejects(
    ()=>client.request('/api/v3/klines',{symbol:'TIMEOUTDIAGUSDT',interval:'17m',limit:1}),
    /REST_REQUEST_TIMEOUT path=\/api\/v3\/klines timeout_ms=5 base=https:\/\/timeout-b\.test/
  );
  assert.equal(attempts,2,'the bounded REST fallback should try each configured host');
  assert.match(client.health().last_error,/REST_REQUEST_TIMEOUT/);
});

test('TEST_FIXTURE: caller deadline also bounds waiting on another client in-flight request',async()=>{
  const baseUrl='https://bounded-shared-inflight-deadline.test';
  let releaseFirst;
  let markStarted;
  const started=new Promise(resolve=>{markStarted=resolve;});
  const slowFetch=()=>new Promise(resolve=>{
    releaseFirst=()=>resolve({status:200,ok:true,headers:new Map(),json:async()=>({ok:true})});
    markStarted();
  });
  const owner=new RestClient({baseUrls:[baseUrl],fetchImpl:slowFetch,timeoutMs:1000,minIntervalMs:0});
  const bounded=new RestClient({baseUrls:[baseUrl],fetchImpl:async()=>{throw new Error('SHARED_REQUEST_SHOULD_NOT_START_TWICE');},timeoutMs:1000,minIntervalMs:0});
  const ownerRequest=owner.request('/api/v3/exchangeInfo');
  await started;
  bounded.requestDeadlineAtMs=Date.now()+40;
  await assert.rejects(
    ()=>bounded.request('/api/v3/exchangeInfo'),
    error=>error?.name==='ScanDeadlineError'&&/MULTI_ANALYST_SCAN_DEADLINE_EXCEEDED/.test(error.message)
  );
  assert.equal(bounded.state,'ERROR');
  releaseFirst();
  await ownerRequest;
});

test('TEST_FIXTURE: whole-scan abort cancels an active REST fetch without falling through to another host',async()=>{
  const baseUrls=['https://abort-scan-a.test','https://abort-scan-b.test'];
  let attempts=0,startedResolve;
  const started=new Promise(resolve=>{startedResolve=resolve;});
  const fetchImpl=(_url,{signal})=>new Promise((resolve,reject)=>{
    attempts++;startedResolve();
    signal.addEventListener('abort',()=>reject(new Error('operation aborted')),{once:true});
  });
  const client=new RestClient({baseUrls,fetchImpl,timeoutMs:9000,minIntervalMs:0,maxRequestsPerMinute:100});
  const controller=new AbortController();
  client.requestAbortSignal=controller.signal;
  const pending=client.request('/api/v3/klines',{symbol:'WHOLESCANABORTUSDT',interval:'15m',limit:200});
  await started;
  controller.abort();
  await assert.rejects(pending,error=>error?.name==='ScanDeadlineError'&&/MULTI_ANALYST_SCAN_DEADLINE_EXCEEDED/.test(error.message));
  assert.equal(attempts,1,'a whole-scan abort must stop fallback attempts immediately');
  assert.match(client.health().last_error,/MULTI_ANALYST_SCAN_DEADLINE_EXCEEDED/);
});

test('TEST_FIXTURE: expired analyst scan deadline blocks outbound REST requests immediately',async()=>{
  let calls=0;
  const client=new RestClient({baseUrls:['https://scan-deadline.test'],timeoutMs:100,minIntervalMs:0,
    fetchImpl:async()=>{calls++;return{status:200,ok:true,headers:new Map(),json:async()=>({})};}});
  client.requestDeadlineAtMs=Date.now()-1;
  await assert.rejects(()=>client.request('/api/v3/exchangeInfo'),/MULTI_ANALYST_SCAN_DEADLINE_EXCEEDED/);
  assert.equal(calls,0,'expired scan deadlines must not start a network request');
  assert.equal(client.health().state,'ERROR');
  assert.match(client.health().last_error,/MULTI_ANALYST_SCAN_DEADLINE_EXCEEDED/);
});

test('TEST_FIXTURE: a long Retry-After never blocks a radar request for hours',async()=>{
  let calls=0;
  const fetchImpl=async()=>{
    calls++;
    return{status:429,headers:new Map([['retry-after','86400']]),ok:false,json:async()=>({})};
  };
  const client=new RestClient({baseUrls:['https://long-cooldown.test'],fetchImpl,timeoutMs:100,minIntervalMs:0,maxRequestsPerMinute:100});
  await assert.rejects(
    ()=>client.request('/api/v3/klines',{symbol:'COOLDOWNTESTUSDT',interval:'1m'}),
    error=>error instanceof RestRateLimitError&&error.retryMs>=86_000_000
  );
  const started=Date.now();
  await assert.rejects(
    ()=>client.request('/api/v3/klines',{symbol:'COOLDOWNTESTUSDT',interval:'5m'}),
    error=>error instanceof RestRateLimitError&&error.retryMs>80_000_000
  );
  assert.ok(Date.now()-started<250,'long server cooldown must defer to the next scan instead of sleeping inside it');
  assert.equal(calls,1,'while the shared ban is active no extra request should be sent');
  assert.ok(client.health().rate_limited_until>Date.now()+80_000_000);
});

test('DHDTech PR market-source acceptance is read-only and rejects regional REST restriction',async()=>{
  const workflow=await readFile(new URL(
    '../../.github/workflows/pre-move-radar-acceptance.yml',import.meta.url
  ),'utf8');
  assert.match(workflow,/production_market_source_readonly:/);
  assert.match(workflow,/if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/build224-multi-analyst-20261007'/);
  assert.match(workflow,/\$BASE\/healthz/);
  assert.match(workflow,/\$BASE\/readyz/);
  assert.match(workflow,/DHDTECH_REST_REGION_GUARD_NOT_CLEAR/);
  assert.match(workflow,/DHDTECH_REST_NOT_LIVE/);
  assert.doesNotMatch(workflow,/background=1|scan=1|real_order_execution:\\s*true/);
});

test('connectivity smoke reports zero REST requests when WebSocket returns terminal HTTP 451',async()=>{
  const source=await readFile(new URL(
    '../tests/market-data-connectivity-smoke.mjs',import.meta.url
  ),'utf8');
  assert.match(source,/websocket === 'LIVE_MESSAGE' \|\| websocket === 'HTTP_451' \? 0 : 1/);
  assert.match(source,/websocket === 'HTTP_451' \? 'NOT_ATTEMPTED_REGION_RESTRICTED'/);
});
