import WebSocket from 'ws';
import {randomUUID} from 'node:crypto';
import {normalizeEpochMs} from '../core/data-quality.mjs';
import {isBinanceRegionRestricted,getBinanceRegionRestriction,subscribeToBinanceRegionRestriction,reportBinanceRegionRestriction} from './binance-rest.mjs';

const toCandle = payload => {
  const k=payload?.k;
  if(payload?.e!=='kline'||!k) return null;
  const receivedAt=Date.now();
  // Validate candle timestamps first to preserve the existing failure precedence.
  const openTime=normalizeEpochMs(k.t, 'openTime');
  const closeTime=normalizeEpochMs(k.T, 'closeTime');
  const eventTime=normalizeEpochMs(Number(payload.E)||receivedAt, 'eventTime');
  return {
    symbol:String(k.s||'').toUpperCase(),openTime,closeTime,
    open:Number(k.o),high:Number(k.h),low:Number(k.l),close:Number(k.c),volume:Number(k.v),
    quoteVolume:Number(k.q),tradeCount:Number(k.n),takerBuyBaseVolume:Number(k.V),
    takerBuyQuoteVolume:Number(k.Q),closed:Boolean(k.x),source:'BINANCE_PUBLIC_WS',
    sourceTime:eventTime,eventTime,receivedAt,
    ageMs:Math.max(0,receivedAt-closeTime),
    transportLatencyMs:Math.max(0,receivedAt-eventTime),timeframe:String(k.i||'')
  };
};

export class BinanceStreamClient {
  constructor({urls,streams,WebSocketImpl=WebSocket,initialBackoffMs=1000,maxBackoffMs=60000,jitterRatio=0.2,
    heartbeatTimeoutMs=90000,maxConnectionMs=82800000,maxReconnectAttempts=Infinity,onCandle=()=>{},onMessage=()=>{},onState=()=>{}}){
    if(!streams.length||streams.length>1024) throw new Error('INVALID_STREAM_COUNT');
    this.urls=[...urls];this.streams=streams.map(x=>x.toLowerCase());this.WebSocketImpl=WebSocketImpl;
    this.initialBackoffMs=initialBackoffMs;this.maxBackoffMs=maxBackoffMs;this.jitterRatio=jitterRatio;
    this.heartbeatTimeoutMs=heartbeatTimeoutMs;this.maxConnectionMs=maxConnectionMs;
    this.maxReconnectAttempts=Number.isFinite(Number(maxReconnectAttempts))?
      Math.max(0,Math.trunc(Number(maxReconnectAttempts))):Infinity;
    this.onCandle=onCandle;this.onMessage=onMessage;this.onState=onState;this.socket=null;this.running=false;
    this.timer=null;this.heartbeatTimer=null;this.connectionTimer=null;this.attempt=0;this.urlIndex=0;
    this.lastMessageAt=null;this.lastConnectedAt=null;this.reconnectCount=0;this.consecutiveReconnectCount=0;
    this.lastConnectionFailure=null;this.state='STOPPED';this.connectionId=null;this.unsubscribeRegionRestriction=null;
  }
  health(){return {state:isBinanceRegionRestricted()?'REGION_RESTRICTED':this.state,
    region_restricted:isBinanceRegionRestricted(),region_restriction:getBinanceRegionRestriction(),
    last_message_at:this.lastMessageAt,last_connected_at:this.lastConnectedAt,
    reconnect_attempts:this.reconnectCount,consecutive_reconnect_attempts:this.consecutiveReconnectCount,
    max_reconnect_attempts:this.maxReconnectAttempts,url:this.urls[this.urlIndex]??null};}
  start(){
    if(this.running)return;
    this.running=true;
    const unsubscribe=subscribeToBinanceRegionRestriction(restriction=>this.stopForRegionRestriction(restriction));
    this.unsubscribeRegionRestriction=unsubscribe;
    if(!this.running){this.unsubscribeRegionRestriction?.();this.unsubscribeRegionRestriction=null;return;}
    this.attempt=0;this.consecutiveReconnectCount=0;this.lastConnectionFailure=null;this.connect();
  }
  stop(){
    this.running=false;
    for(const t of [this.timer,this.heartbeatTimer,this.connectionTimer])if(t)clearTimeout(t);
    this.timer=this.heartbeatTimer=this.connectionTimer=null;
    this.unsubscribeRegionRestriction?.();this.unsubscribeRegionRestriction=null;
    const socket=this.socket;this.socket=null;this.connectionId=null;
    try{socket?.close();}catch{}
    this.state=isBinanceRegionRestricted()?'REGION_RESTRICTED':'STOPPED';
    this.onState(this.state,isBinanceRegionRestricted()?'BINANCE_REGION_RESTRICTED:HTTP_451':undefined);
  }
  stopForRegionRestriction(restriction=getBinanceRegionRestriction()){
    if(!this.running&&this.state==='REGION_RESTRICTED')return;
    this.running=false;
    for(const t of [this.timer,this.heartbeatTimer,this.connectionTimer])if(t)clearTimeout(t);
    this.timer=this.heartbeatTimer=this.connectionTimer=null;
    this.unsubscribeRegionRestriction?.();this.unsubscribeRegionRestriction=null;
    const socket=this.socket;this.socket=null;this.connectionId=null;
    try{if(typeof socket?.terminate==='function')socket.terminate();else socket?.close();}catch{}
    const reason=String(restriction?.message||'BINANCE_REGION_RESTRICTED:HTTP_451');
    this.lastConnectionFailure=reason;
    this.state='REGION_RESTRICTED';
    this.onState(this.state,reason);
  }
  url(){const u=new URL(this.urls[this.urlIndex]);u.searchParams.set('streams',this.streams.join('/'));return u.toString();}
  scheduleReconnect(reason){
    if(isBinanceRegionRestricted()){this.stopForRegionRestriction();return;}
    if(!this.running)return;
    const why=String(reason||'WS_CLOSED');
    if(this.reconnectCount>=this.maxReconnectAttempts){
      this.running=false;
      if(this.timer)clearTimeout(this.timer);
      this.timer=null;
      this.state='DEGRADED';
      this.onState(this.state,'WS_RECONNECT_LIMIT_REACHED:'+why);
      return;
    }
    this.state='BACKING_OFF';this.onState(this.state,why);
    const exp=Math.min(this.maxBackoffMs,this.initialBackoffMs*(2**this.attempt));
    const delay=Math.min(this.maxBackoffMs,Math.round(exp+exp*this.jitterRatio*Math.random()));
    this.attempt++;this.reconnectCount++;this.consecutiveReconnectCount++;
    this.timer=setTimeout(()=>{this.timer=null;this.urlIndex=(this.urlIndex+1)%this.urls.length;this.connect();},delay);
  }
  connect(){
    if(isBinanceRegionRestricted()){this.stopForRegionRestriction();return;}
    if(!this.running)return;this.state='CONNECTING';this.onState(this.state);
    this.lastConnectionFailure=null;
    const id=randomUUID();this.connectionId=id;let socket;
    try{socket=new this.WebSocketImpl(this.url());}catch(e){this.scheduleReconnect(String(e?.message??e));return;}
    this.socket=socket;
    const guard=fn=>(...args)=>{
      if(this.connectionId!==id)return;
      if(isBinanceRegionRestricted()){this.stopForRegionRestriction();return;}
      fn(...args);
    };
    socket.on('open',guard(()=>{
      this.lastConnectedAt=Date.now();this.lastMessageAt=this.lastConnectedAt;this.attempt=0;this.consecutiveReconnectCount=0;this.state='LIVE';this.onState(this.state);
      this.connectionTimer=setTimeout(()=>{try{socket.close();}catch{}},this.maxConnectionMs);
      this.heartbeatTimer=setTimeout(()=>this.checkHeartbeat(socket),this.heartbeatTimeoutMs);
    }));
    socket.on('message',guard(raw=>{
      this.lastMessageAt=Date.now();this.state='LIVE';
      try{const x=JSON.parse(raw.toString());const payload=x?.data??x;this.onMessage(payload);const candle=toCandle(payload);if(candle)this.onCandle(candle);}
      catch(e){this.onState(this.state,'INVALID_WS_JSON:'+String(e?.message??e));}
    }));
    socket.on('ping',guard(()=>{try{socket.pong?.();}catch{}}));
    socket.on('unexpected-response',guard((request,response)=>{
      const status=Number(response?.statusCode);
      try{response?.resume?.();}catch{}
      if(status===451){
        reportBinanceRegionRestriction('BINANCE_REGION_RESTRICTED:WS_HTTP_451');
        return;
      }
      this.lastConnectionFailure=Number.isFinite(status)?'WS_HTTP_'+status:'WS_UNEXPECTED_RESPONSE';
      try{socket.terminate?.();}catch{try{socket.close();}catch{}}
    }));
    socket.on('error',guard(e=>this.onState(this.state,'WS_ERROR:'+String(e?.message??e))));
    socket.on('close',guard(()=>{for(const t of [this.heartbeatTimer,this.connectionTimer])if(t)clearTimeout(t);
      this.heartbeatTimer=this.connectionTimer=null;this.socket=null;
      const reason=this.lastConnectionFailure||'WS_CLOSED';this.lastConnectionFailure=null;
      if(this.running)this.scheduleReconnect(reason);}));
  }
  checkHeartbeat(socket){
    if(isBinanceRegionRestricted()){this.stopForRegionRestriction();return;}
    if(!this.running||this.socket!==socket)return;
    if(this.lastMessageAt&&Date.now()-this.lastMessageAt>this.heartbeatTimeoutMs){try{socket.terminate?.();}catch{try{socket.close();}catch{}}return;}
    this.heartbeatTimer=setTimeout(()=>this.checkHeartbeat(socket),this.heartbeatTimeoutMs);
  }
}
export {toCandle};
