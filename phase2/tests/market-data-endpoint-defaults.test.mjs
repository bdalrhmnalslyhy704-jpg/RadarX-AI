import assert from 'node:assert/strict';
import test from 'node:test';

delete process.env.BINANCE_WS_URLS;
delete process.env.BINANCE_REST_URLS;

const {
  CONFIG,DEFAULT_PUBLIC_SPOT_REST_URLS,DEFAULT_PUBLIC_SPOT_WS_URLS,
  resolvePublicSpotRestUrls,resolvePreMoveSpotRestUrls,resolveFastPublicSpotRestUrls,
  resolvePublicSpotWsUrls
} = await import('../config.mjs?market-data-endpoint-defaults');

test('default Spot REST source list contains only official Binance hosts with data-api first',()=>{
  assert.deepEqual(DEFAULT_PUBLIC_SPOT_REST_URLS,[
    'https://data-api.binance.vision',
    'https://api-gcp.binance.com',
    'https://api.binance.com',
    'https://api1.binance.com',
    'https://api2.binance.com',
    'https://api3.binance.com',
    'https://api4.binance.com'
  ]);
  assert.deepEqual(CONFIG.rest.urls,DEFAULT_PUBLIC_SPOT_REST_URLS);
});

test('fast Spot REST scanners always probe data-api first and use one bounded official backup',()=>{
  const expected=['https://data-api.binance.vision','https://api-gcp.binance.com'];
  for(const index of [0,1,4,6]){
    assert.deepEqual(resolveFastPublicSpotRestUrls(DEFAULT_PUBLIC_SPOT_REST_URLS,index),expected);
    assert.deepEqual(resolvePreMoveSpotRestUrls(DEFAULT_PUBLIC_SPOT_REST_URLS,index),expected);
  }
});

test('REST URL overrides cannot introduce arbitrary or non-HTTPS data providers',()=>{
  const resolved=resolvePublicSpotRestUrls(
    {BINANCE_REST_URLS:'https://api4.binance.com,https://evil.example,ftp://api.binance.com'}
  );
  assert.deepEqual(resolved,DEFAULT_PUBLIC_SPOT_REST_URLS);
  assert.deepEqual(resolveFastPublicSpotRestUrls([
    'https://evil.example','https://api-gcp.binance.com','https://data-api.binance.vision'
  ],6),['https://data-api.binance.vision','https://api-gcp.binance.com']);
});

test('default Spot WebSocket endpoints use data-only stream first and one official fallback',()=>{
  assert.deepEqual(DEFAULT_PUBLIC_SPOT_WS_URLS,[
    'wss://data-stream.binance.vision/stream',
    'wss://stream.binance.com:9443/stream'
  ]);
  assert.deepEqual(CONFIG.websocket.urls,DEFAULT_PUBLIC_SPOT_WS_URLS);
  assert.deepEqual(CONFIG.moveRadar.websocket.urls,DEFAULT_PUBLIC_SPOT_WS_URLS);
});

test('WebSocket overrides cannot introduce arbitrary hosts',()=>{
  assert.deepEqual(resolvePublicSpotWsUrls({
    BINANCE_WS_URLS:'wss://custom.example/stream,wss://stream.binance.com:9443/stream'
  }),DEFAULT_PUBLIC_SPOT_WS_URLS);
  assert.deepEqual(resolvePublicSpotWsUrls({}),DEFAULT_PUBLIC_SPOT_WS_URLS);
});
