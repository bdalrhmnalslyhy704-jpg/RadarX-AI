import {createHash,randomUUID} from 'node:crypto';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,open,readFile,rename,rm,stat} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';

const SCHEMA='RADARX_NEURAL_CLOSURE_RESUMABLE_COLLECTION_V1';
const INTERVAL_MS=Object.freeze({'1m':60_000,'5m':300_000,'15m':900_000});
const hash=value=>createHash('sha256').update(value).digest('hex');
const sleep=ms=>new Promise(resolveSleep=>setTimeout(resolveSleep,ms));

let requestWeightLimit=6000;
let requestWeightReserveFraction=0.5;
let requestWeightTokens=requestWeightLimit*requestWeightReserveFraction;
let requestWeightLast=Date.now();

export function configureBinanceRequestWeightLimit(limit,{reserveFraction=0.5}={}){
  if(!Number.isFinite(Number(limit))||Number(limit)<100||
    !Number.isFinite(reserveFraction)||reserveFraction<=0||reserveFraction>0.8)
    throw new TypeError('BINANCE_REQUEST_WEIGHT_LIMIT_INVALID');
  requestWeightLimit=Number(limit);
  requestWeightReserveFraction=reserveFraction;
  requestWeightTokens=Math.min(requestWeightTokens,requestWeightLimit*reserveFraction);
  requestWeightLast=Date.now();
  return {limit:requestWeightLimit,reserve_fraction:requestWeightReserveFraction,
    reserved_capacity:Math.floor(requestWeightLimit*reserveFraction)};
}

async function consumeRequestWeight(weight){
  const cost=Number(weight);
  const capacity=requestWeightLimit*requestWeightReserveFraction;
  const refillPerMs=capacity/60_000;
  if(!Number.isFinite(cost)||cost<=0||cost>capacity)
    throw new Error('BINANCE_REQUEST_WEIGHT_INVALID:'+weight);
  for(;;){
    const now=Date.now();
    requestWeightTokens=Math.min(capacity,
      requestWeightTokens+Math.max(0,now-requestWeightLast)*refillPerMs);
    requestWeightLast=now;
    if(requestWeightTokens>=cost){
      requestWeightTokens-=cost;
      return;
    }
    await sleep(Math.ceil((cost-requestWeightTokens)/refillPerMs)+25);
  }
}

async function atomicWrite(path,value){
  await mkdir(dirname(path),{recursive:true});
  const tmp=path+'.tmp-'+process.pid+'-'+randomUUID();
  const handle=await open(tmp,'wx',0o600);
  try{
    await handle.writeFile(value);
    await handle.sync();
    await handle.close();
    await rename(tmp,path);
  }catch(error){
    await handle.close().catch(()=>{});
    await rm(tmp,{force:true}).catch(()=>{});
    throw error;
  }
}

async function acquireLock(path){
  await mkdir(dirname(path),{recursive:true});
  for(let attempt=0;attempt<3;attempt++){
    try{
      const handle=await open(path,'wx',0o600);
      await handle.writeFile(JSON.stringify({pid:process.pid,created_at:new Date().toISOString()}));
      await handle.sync();
      return async()=>{
        await handle.close().catch(()=>{});
        await rm(path,{force:true}).catch(()=>{});
      };
    }catch(error){
      if(error.code!=='EEXIST')throw error;
      let owner=null;
      try{owner=JSON.parse(await readFile(path,'utf8'));}catch{}
      const pid=Number(owner?.pid);
      if(!Number.isSafeInteger(pid)||pid<=0){
        const info=await stat(path).catch(()=>null);
        if(info&&Date.now()-info.mtimeMs<60_000)throw new Error('COLLECTION_LOCK_INITIALIZING');
      }
      let alive=false;
      if(Number.isSafeInteger(pid)&&pid>0){
        try{process.kill(pid,0);alive=true;}
        catch(signalError){alive=signalError.code==='EPERM';}
      }
      if(alive)throw new Error('COLLECTION_LOCK_HELD_BY_PID:'+pid);
      await rm(path,{force:true});
    }
  }
  throw new Error('COLLECTION_LOCK_ACQUISITION_FAILED');
}

function validateCandle(row,interval,start,end){
  const step=INTERVAL_MS[interval];
  const at=Number(row?.[0]??row?.openTime??row?.open_time);
  const open=Number(row?.[1]??row?.open);
  const high=Number(row?.[2]??row?.high);
  const low=Number(row?.[3]??row?.low);
  const close=Number(row?.[4]??row?.close);
  const volume=Number(row?.[5]??row?.volume);
  if(!Number.isSafeInteger(at)||at<start||at>end||(at-start)%step!==0)
    throw new Error('CANDLE_TIMESTAMP_INVALID');
  if(![open,high,low,close,volume].every(Number.isFinite)||open<=0||high<=0||low<=0||close<=0||volume<0||
    high<Math.max(open,low,close)||low>Math.min(open,close))
    throw new Error('CANDLE_OHLCV_INVALID');
  return at;
}

async function verifyChunk(path,record,interval){
  try{
    const bytes=await readFile(path);
    if(hash(bytes)!==record.sha256)return false;
    const rows=JSON.parse(bytes.toString('utf8'));
    const expected=Math.floor((record.endTime-record.startTime)/INTERVAL_MS[interval])+1;
    if(!Array.isArray(rows)||rows.length!==record.count||rows.length!==expected||!rows.length)return false;
    let previous=null;
    for(const row of rows){
      const at=validateCandle(row,interval,record.startTime,record.endTime);
      if(previous!==null&&at!==previous+INTERVAL_MS[interval])return false;
      previous=at;
    }
    return rows[0][0]===record.startTime&&previous===record.endTime;
  }catch{return false;}
}

async function retry(fetchPage,args,{maxRetries,baseDelayMs,maxDelayMs,sleepFn,onAttempt}){
  let lastError;
  for(let attempt=0;attempt<=maxRetries;attempt++){
    onAttempt?.(attempt>0);
    try{return await fetchPage(args);}
    catch(error){
      lastError=error;
      const status=Number(error?.status??0);
      const code=String(error?.code??'');
      const transient=status===429||status===408||status>=500||
        error?.name==='TimeoutError'||
        ['ETIMEDOUT','ECONNRESET','ECONNREFUSED','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH',
         'UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT'].includes(code);
      if(!transient||attempt===maxRetries)break;
      const retryAfter=Number(error?.retryAfterMs??0);
      const delay=retryAfter>0?retryAfter:Math.min(maxDelayMs,baseDelayMs*(2**attempt));
      await sleepFn(delay);
    }
  }
  throw lastError??new Error('COLLECTION_REQUEST_FAILED');
}

export async function collectResumableKlines({
  symbols,intervals=['1m','5m','15m'],startTime,endTime,outputDir,manifestPath,
  pageLimit=1000,chunkPages=1,maxRetries=5,baseDelayMs=500,maxDelayMs=30_000,
  symbolStartTimes={},intervalStartTimes={},
  fetchPage=fetchBinanceSpotKlinesPage,sleepFn=sleep,stopAfterChunks=Infinity,onProgress=()=>{}
}={}){
  if(!Array.isArray(symbols)||!symbols.length||symbols.some(s=>typeof s!=='string'||!/^[A-Z0-9]{2,30}USDT$/.test(s))||
    !Array.isArray(intervals)||!intervals.length||intervals.some(i=>!INTERVAL_MS[i])||
    !Number.isSafeInteger(startTime)||!Number.isSafeInteger(endTime)||endTime<startTime||
    typeof outputDir!=='string'||!outputDir||typeof manifestPath!=='string'||!manifestPath||
    !Number.isInteger(pageLimit)||pageLimit<1||pageLimit>1000||
    !Number.isInteger(chunkPages)||chunkPages<1||chunkPages>100||
    !Number.isInteger(maxRetries)||maxRetries<0||maxRetries>20||
    !symbolStartTimes||typeof symbolStartTimes!=='object'||Array.isArray(symbolStartTimes)||
    Object.entries(symbolStartTimes).some(([symbol,value])=>
      !symbols.includes(symbol)||!Number.isSafeInteger(Number(value)))||
    !intervalStartTimes||typeof intervalStartTimes!=='object'||Array.isArray(intervalStartTimes)||
    Object.entries(intervalStartTimes).some(([key,value])=>{
      const [symbol,interval]=key.split('|');
      return !symbols.includes(symbol)||!INTERVAL_MS[interval]||
        !Number.isSafeInteger(Number(value));
    })||
    typeof fetchPage!=='function')
    throw new TypeError('RESUMABLE_COLLECTION_ARGUMENTS_INVALID');
  const lockPath=resolve(manifestPath)+'.lock';
  const release=await acquireLock(lockPath);
  try{
    const sortedSymbols=[...new Set(symbols)].sort();
    const config={symbols:sortedSymbols,intervals:[...new Set(intervals)].sort(),
      startTime,endTime,pageLimit,chunkPages,
      symbolStartTimes:Object.fromEntries(sortedSymbols
        .filter(symbol=>symbolStartTimes[symbol]!==undefined)
        .map(symbol=>[symbol,Number(symbolStartTimes[symbol])])),
      intervalStartTimes:Object.fromEntries(Object.entries(intervalStartTimes)
        .map(([key,value])=>[key,Number(value)]).sort((a,b)=>a[0].localeCompare(b[0])))};
    await mkdir(outputDir,{recursive:true});
    let manifest;
    try{manifest=JSON.parse(await readFile(manifestPath,'utf8'));}
    catch(error){if(error.code!=='ENOENT')throw error;manifest=null;}
    if(manifest){
      if(manifest.schema!==SCHEMA||JSON.stringify(manifest.config)!==JSON.stringify(config))
        throw new Error('COLLECTION_MANIFEST_CONFIG_MISMATCH');
    }else{
      manifest={schema:SCHEMA,config,tasks:{},stats:{chunksCompleted:0,chunksReused:0,requests:0,retries:0}};
    }
    manifest.stats.chunksReused??=0;
    await atomicWrite(manifestPath,JSON.stringify(manifest));
    let completedThisRun=0,reusedThisRun=0;
    const width=interval=>INTERVAL_MS[interval]*pageLimit*chunkPages;
    for(const symbol of config.symbols){
      for(const interval of config.intervals){
        const taskKey=symbol+'|'+interval;
        const task=manifest.tasks[taskKey]??={symbol,interval,status:'PENDING',chunks:[],records:0,failed_requests:0};
        const step=INTERVAL_MS[interval];
        const requestedStart=Math.max(startTime,
          Number(config.intervalStartTimes[taskKey]??config.symbolStartTimes[symbol]??startTime));
        const first=Math.ceil(requestedStart/step)*step;
        const last=Math.floor(endTime/step)*step;
        if(last<first){task.status='COMPLETE_EMPTY_RANGE';await atomicWrite(manifestPath,JSON.stringify(manifest));continue;}
        task.requested_start_time=requestedStart;
        task.aligned_start_time=first;task.aligned_end_time=last;
        await atomicWrite(manifestPath,JSON.stringify(manifest));
        for(let chunkStart=first;chunkStart<=last;chunkStart+=width(interval)){
          const chunkEnd=Math.min(last,chunkStart+width(interval)-step);
          const key=chunkStart+'-'+chunkEnd;
          const file=symbol+'.'+interval+'.'+chunkStart+'.'+chunkEnd+'.json';
          const path=join(outputDir,file);
          const existing=task.chunks.find(item=>item.key===key&&item.status==='COMPLETE');
          if(existing&&await verifyChunk(path,existing,interval)){
            reusedThisRun++;manifest.stats.chunksReused++;continue;
          }
          if(existing){existing.status='CORRUPT_RECOLLECT_REQUIRED';task.status='INCOMPLETE';await atomicWrite(manifestPath,JSON.stringify(manifest));}
          const rows=[];
          let cursor=chunkStart;
          while(cursor<=chunkEnd){
            let payload;
            try{
              payload=await retry(fetchPage,{symbol,interval,startTime:cursor,endTime:chunkEnd,limit:pageLimit},
                {maxRetries,baseDelayMs,maxDelayMs,sleepFn,onAttempt:isRetry=>{
                  manifest.stats.requests++;
                  if(isRetry)manifest.stats.retries++;
                }});
            }catch(error){
              task.failed_requests++;
              task.status='INCOMPLETE';
              task.last_error=String(error?.message??error);
              task.last_http_status=Number(error?.status??0)||null;
              await atomicWrite(manifestPath,JSON.stringify(manifest));
              throw error;
            }
            if(!Array.isArray(payload))throw new TypeError('BINANCE_KLINE_RESPONSE_NOT_ARRAY');
            if(!payload.length)break;
            const validated=payload.map(row=>({at:validateCandle(row,interval,chunkStart,chunkEnd),row}))
              .sort((a,b)=>a.at-b.at);
            for(let index=1;index<validated.length;index++){
              if(validated[index].at===validated[index-1].at)throw new Error('CANDLE_DUPLICATE_TIMESTAMP');
              if(validated[index].at!==validated[index-1].at+step)
                throw new Error('CANDLE_GAP:'+validated[index-1].at+step+':'+validated[index].at);
            }
            if(rows.length&&validated.length&&validated[0].at!==Number(rows.at(-1)[0])+step)
              throw new Error('CANDLE_PAGE_BOUNDARY_GAP');
            rows.push(...validated.map(item=>item.row));
            const finalAt=validated.at(-1).at;
            if(!Number.isSafeInteger(finalAt)||finalAt<cursor)throw new Error('CANDLE_PAGINATION_STALLED');
            cursor=finalAt+step;
            if(payload.length<pageLimit)break;
          }
          const expected=Math.floor((chunkEnd-chunkStart)/step)+1;
          if(rows.length!==expected){
            const observed=new Set(rows.map(row=>Number(row?.[0]??row?.openTime??row?.open_time)));
            task.missing_intervals=[];
            for(let at=chunkStart;at<=chunkEnd&&task.missing_intervals.length<1000;at+=step)
              if(!observed.has(at))task.missing_intervals.push(at);
            task.status='INCOMPLETE';
            task.last_error='CANDLE_COVERAGE_INCOMPLETE:'+rows.length+':'+expected;
            await atomicWrite(manifestPath,JSON.stringify(manifest));
            throw new Error(task.last_error);
          }
          const bytes=Buffer.from(JSON.stringify(rows));
          await atomicWrite(path,bytes);
          const record={key,file,sha256:hash(bytes),count:rows.length,startTime:chunkStart,endTime:chunkEnd,
            firstOpenTime:chunkStart,lastOpenTime:Number(rows.at(-1)[0]),status:'COMPLETE'};
          if(!await verifyChunk(path,record,interval))throw new Error('PERSISTED_CHUNK_READBACK_FAILED');
          const index=task.chunks.findIndex(item=>item.key===key);
          if(index>=0)task.chunks[index]=record;else task.chunks.push(record);
          task.records=task.chunks.filter(item=>item.status==='COMPLETE').reduce((sum,item)=>sum+item.count,0);
          task.status='IN_PROGRESS';
          manifest.stats.chunksCompleted++;
          completedThisRun++;
          await atomicWrite(manifestPath,JSON.stringify(manifest));
          onProgress({symbol,interval,chunk:key,records:rows.length,completedThisRun});
          if(completedThisRun>=stopAfterChunks)
            return {status:'STOPPED_AT_CHECKPOINT',manifest,completedThisRun,reusedThisRun};
        }
        task.status=task.chunks.length&&task.chunks.every(item=>item.status==='COMPLETE')?'COMPLETE':'INCOMPLETE';
        await atomicWrite(manifestPath,JSON.stringify(manifest));
      }
    }
    return {status:'COLLECTION_COMPLETE',manifest,completedThisRun,reusedThisRun};
  }finally{await release();}
}

export async function fetchBinanceSpotKlinesPage({
  symbol,interval,startTime,endTime,limit=1000,baseUrl='https://data-api.binance.vision',
  timeoutMs=15_000,fetchImpl=fetch
}={}){
  if(typeof symbol!=='string'||!/^[A-Z0-9]{2,30}USDT$/.test(symbol)||!INTERVAL_MS[interval]||
    !Number.isSafeInteger(startTime)||!Number.isSafeInteger(endTime)||endTime<startTime||
    !Number.isInteger(limit)||limit<1||limit>1000||typeof fetchImpl!=='function')
    throw new TypeError('BINANCE_PAGE_ARGUMENTS_INVALID');
  const url=new URL('/api/v3/klines',baseUrl);
  url.searchParams.set('symbol',symbol);url.searchParams.set('interval',interval);
  url.searchParams.set('startTime',String(startTime));url.searchParams.set('endTime',String(endTime));
  url.searchParams.set('limit',String(limit));
  await consumeRequestWeight(2);
  const response=await fetchImpl(url,{signal:AbortSignal.timeout(timeoutMs),headers:{accept:'application/json'}});
  if(!response.ok){
    const error=new Error('BINANCE_HTTP_'+response.status);
    error.status=response.status;
    error.retryAfterMs=Number(response.headers.get('retry-after'))*1000||0;
    if(response.status===451)error.code='BINANCE_REGION_RESTRICTED_HTTP_451';
    throw error;
  }
  const payload=await response.json();
  if(!Array.isArray(payload))throw new TypeError('BINANCE_KLINE_RESPONSE_NOT_ARRAY');
  return payload;
}

export const RESUMABLE_COLLECTION_MANIFEST_SCHEMA=SCHEMA;
