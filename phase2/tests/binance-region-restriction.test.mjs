import test from 'node:test';
import assert from 'node:assert/strict';
import {BinanceStreamClient} from '../market/binance-ws.mjs';
import {BinanceAllMarketTickerClient} from '../market/binance-market-ticker-ws.mjs';
import {isBinanceRegionRestricted} from '../market/binance-rest.mjs';

class Socket {
  static instances=[];
  constructor(url){this.url=url;this.handlers={};Socket.instances.push(this);}
  on(name,fn){this.handlers[name]=fn;}
  emit(name,...args){this.handlers[name]?.(...args);}
  close(){this.closed=true;}
  terminate(){this.terminated=true;this.emit('close');}
  pong(){}
}

test('WebSocket HTTP 451 latches source restriction and stops both Binance feed clients',()=>{
  Socket.instances.length=0;
  const streamStates=[],tickerStates=[];
  const stream=new BinanceStreamClient({
    urls:['wss://data-stream.binance.vision/stream','wss://stream.binance.com:9443/stream'],
    streams:['btcusdt@kline_15m'],
    WebSocketImpl:Socket,
    heartbeatTimeoutMs:1000,
    maxConnectionMs:1000,
    onState:(state,reason)=>streamStates.push({state,reason})
  });
  const ticker=new BinanceAllMarketTickerClient({
    urls:['wss://data-stream.binance.vision/stream','wss://stream.binance.com:9443/stream'],
    WebSocketImpl:Socket,
    heartbeatTimeoutMs:1000,
    maxConnectionMs:1000,
    onState:(state,reason)=>tickerStates.push({state,reason})
  });

  stream.start();
  ticker.start();
  assert.equal(Socket.instances.length,2);
  const streamSocket=Socket.instances[0];
  const tickerSocket=Socket.instances[1];
  streamSocket.emit('open');
  tickerSocket.emit('open');
  assert.equal(stream.health().state,'LIVE');
  assert.equal(ticker.health().state,'LIVE');

  let resumed=false;
  streamSocket.emit('unexpected-response',{},{
    statusCode:451,
    resume(){resumed=true;}
  });

  assert.equal(resumed,true);
  assert.equal(isBinanceRegionRestricted(),true);
  assert.equal(stream.running,false);
  assert.equal(ticker.running,false);
  assert.equal(stream.health().state,'REGION_RESTRICTED');
  assert.equal(ticker.health().state,'REGION_RESTRICTED');
  assert.equal(streamSocket.terminated,true);
  assert.equal(tickerSocket.terminated,true);
  assert.ok(streamStates.some(item=>item.state==='REGION_RESTRICTED'));
  assert.ok(tickerStates.some(item=>item.state==='REGION_RESTRICTED'));

  const lateStream=new BinanceStreamClient({
    urls:['wss://data-stream.binance.vision/stream'],
    streams:['ethusdt@kline_15m'],
    WebSocketImpl:Socket
  });
  lateStream.start();
  assert.equal(Socket.instances.length,2,'no WebSocket mirror may be opened after HTTP 451');
  assert.equal(lateStream.running,false);
  assert.equal(lateStream.health().state,'REGION_RESTRICTED');
});
