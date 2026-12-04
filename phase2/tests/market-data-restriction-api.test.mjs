import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApiServer} from '../http/api.mjs';
import {DurableStore} from '../core/store.mjs';
import {NoopPushProvider} from '../push/index.mjs';
import {registerBinanceRegionRestriction} from '../market/binance-rest.mjs';

test('market APIs fail closed and never serve cached Binance snapshots after HTTP 451',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'radarx-market-restriction-api-'));
  const store=await new DurableStore({dir}).init();
  const restricted=registerBinanceRegionRestriction({
    host:'data-api.binance.vision',path:'/api/v3/ticker/24hr',reason:'HTTP_451'
  });
  assert.equal(restricted.host,'data-api.binance.vision');
  const rest={
    baseUrls:['https://data-api.binance.vision','https://api-gcp.binance.com'],
    currentBaseIndex:0,timeoutMs:3500,minIntervalMs:0,maxRequestsPerMinute:240,
    fetchImpl:async()=>{throw new Error('TEST_MUST_NOT_REACH_BINANCE_AFTER_451');},
    request:async()=>{throw new Error('TEST_MUST_NOT_REACH_BINANCE_AFTER_451');},
    klines:async()=>{throw new Error('TEST_MUST_NOT_REACH_BINANCE_AFTER_451');},
    depth:async()=>{throw new Error('TEST_MUST_NOT_REACH_BINANCE_AFTER_451');}
  };
  const config={
    auth:{secret:'TEST_FIXTURE_AUTH_SECRET',allowedOrigins:[]},
    api:{maxBodyBytes:65536,rateLimitPerMinute:100},
    marketRadar:{minQuoteVolume24h:750000}
  };
  const monitor={health:()=>({database:{state:'LIVE'},websocket:{state:'LIVE'},rest:{state:'REGION_RESTRICTED'}})};
  const server=createApiServer({
    config,store,monitor,pushProvider:new NoopPushProvider(),marketRadarRest:rest
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  try{
    for(const path of [
      '/api/market-radar?quote=USDT&limit=20',
      '/api/pre-move-radar?quote=USDT&limit=10',
      '/api/pre-move-radar-status',
      '/api/adaptive-trader/status',
      '/api/adaptive-trader/market-snapshot'
    ]){
      const response=await fetch(base+path);
      assert.equal(response.status,503,path+' must fail closed after HTTP 451');
      const body=await response.json();
      assert.equal(body.status,'DATA_UNAVAILABLE',path);
      assert.equal(body.error,'BINANCE_REGION_RESTRICTED',path);
      assert.equal(body.market_data_source.status,'REGION_RESTRICTED',path);
      assert.equal(body.market_data_source.live,false,path);
      assert.deepEqual(body.candidates,[],path+' must not expose cached candidates');
      assert.equal(body.meta.live,false,path);
      assert.equal(body.meta.paper_trading,true,path);
      assert.equal(body.meta.real_order_execution,false,path);
    }
  }finally{
    server.stopPreMoveWatchWorker?.();
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});
