import assert from 'node:assert/strict';
import test from 'node:test';

delete process.env.BINANCE_WS_URLS;
delete process.env.BINANCE_REST_URLS;

const {
  CONFIG,DEFAULT_PUBLIC_SPOT_REST_URLS,DEFAULT_PUBLIC_SPOT_WS_URLS,
  resolvePublicSpotRestUrls,resolvePreMoveSpotRestUrls,resolveFastPublicSpotRestUrls,
  resolvePublicSpotWsUrls
} = await import('../config.mjs?market-data-endpoint-defaults');

test('default Spot REST source is only Binance dedicated public market data',()=>{
  assert.deepEqual(DEFAULT_PUBLIC_SPOT_REST_URLS,['https://data-api.binance.vision']);
  assert.deepEqual(CONFIG.rest.urls,DEFAULT_PUBLIC_SPOT_REST_URLS);
});

test('fast Spot REST scanners stay on the dedicated public-data host unless an operator opts in another mirror',()=>{
  for(const index of [0,1,4,6]){
    assert.deepEqual(resolveFastPublicSpotRestUrls(DEFAULT_PUBLIC_SPOT_REST_URLS,index),['https://data-api.binance.vision']);
    assert.deepEqual(resolvePreMoveSpotRestUrls(DEFAULT_PUBLIC_SPOT_REST_URLS,index),['https://data-api.binance.vision']);
  }
  const optedIn=['https://data-api.binance.vision','https://api-gcp.binance.com'];
  assert.deepEqual(resolveFastPublicSpotRestUrls(optedIn),optedIn);
});

test('REST URL overrides reject arbitrary providers and opt-in only explicitly approved HTTPS mirrors',()=>{
  const resolved=resolvePublicSpotRestUrls(
    {BINANCE_REST_URLS:'https://api4.binance.com,https://evil.example,ftp://api.binance.com'}
  );
  assert.deepEqual(resolved,['https://data-api.binance.vision','https://api4.binance.com']);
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
