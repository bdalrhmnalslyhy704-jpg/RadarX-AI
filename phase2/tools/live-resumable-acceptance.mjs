#!/usr/bin/env node
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import readline from 'node:readline';

const here=dirname(fileURLToPath(import.meta.url));
const repoRoot=resolve(here,'../..');
const symbols=['ADAUSDT','BTCUSDT','ETHUSDT'];
const intervals=['1m','5m','15m'];
const step={'1m':60_000,'5m':300_000,'15m':900_000};
const outputDir=resolve('artifacts/live-resume/raw');
const manifestPath=resolve('artifacts/live-resume/manifest.json');
const reportPath=resolve('reports/live-resumable-collection-test.json');
const symbolsFile=resolve('artifacts/live-resume/symbols.json');
const pageLimit=50,chunkPages=1,interruptAt=12;
const endTime=Math.floor(Date.now()/900_000)*900_000-900_000;
const startTime=endTime-6*60*60_000;
const sha=value=>createHash('sha256').update(value).digest('hex');
const fail=message=>{throw new Error(message);};
await mkdir(outputDir,{recursive:true});
await mkdir(dirname(manifestPath),{recursive:true});
await mkdir(dirname(reportPath),{recursive:true});
await writeFile(symbolsFile,JSON.stringify(symbols,null,2)+'\n');
const cli=join(here,'collect-neural-closure-resumable.mjs');
const args=[cli,'--symbolsFile',symbolsFile,'--outputDir',outputDir,'--manifest',manifestPath,
  '--intervals',intervals.join(','),'--startTime',String(startTime),'--endTime',String(endTime),
  '--pageLimit',String(pageLimit),'--chunkPages',String(chunkPages),'--maxRetries','5'];

function runCollector(interrupt=null){
  return new Promise((resolveRun,rejectRun)=>{
    const child=spawn(process.execPath,args,{cwd:repoRoot,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='',killed=false;
    const lines=readline.createInterface({input:child.stdout});
    lines.on('line',line=>{
      stdout+=line+'\n';process.stdout.write(line+'\n');
      if(interrupt!==null){
        try{
          const event=JSON.parse(line);
          if(event.event==='COLLECTION_CHUNK_COMMITTED'&&Number(event.completedThisRun)>=interrupt&&!killed){
            killed=true;child.kill('SIGKILL');
          }
        }catch{}
      }
    });
    child.stderr.on('data',data=>{stderr+=data.toString();process.stderr.write(data);});
    const timeout=setTimeout(()=>{
      child.kill('SIGKILL');rejectRun(new Error('LIVE_COLLECTION_TEST_TIMEOUT'));
    },20*60_000);
    child.on('error',error=>{clearTimeout(timeout);rejectRun(error);});
    child.on('close',(code,signal)=>{clearTimeout(timeout);resolveRun({code,signal,killed,stdout,stderr});});
  });
}

function getChunks(manifest){
  return Object.values(manifest.tasks).flatMap(task=>(task.chunks||[])
    .filter(chunk=>chunk.status==='COMPLETE')
    .map(chunk=>({...chunk,symbol:task.symbol,interval:task.interval})));
}
async function verifyChunks(manifest){
  let rowsTotal=0,bytesTotal=0;
  for(const [key,task] of Object.entries(manifest.tasks)){
    const chunks=[...(task.chunks||[])].filter(chunk=>chunk.status==='COMPLETE')
      .sort((a,b)=>a.startTime-b.startTime);
    let last=null;
    for(const chunk of chunks){
      const bytes=await readFile(join(outputDir,chunk.file));
      if(sha(bytes)!==chunk.sha256)fail('CHUNK_SHA_MISMATCH:'+key+':'+chunk.file);
      const rows=JSON.parse(bytes.toString('utf8'));
      if(!Array.isArray(rows)||rows.length!==chunk.count||!rows.length)fail('CHUNK_COUNT_INVALID:'+key);
      const times=rows.map(row=>Number(row[0]));
      if(times[0]!==chunk.startTime||times.at(-1)!==chunk.endTime)fail('CHUNK_BOUNDARY_INVALID:'+key);
      for(let i=1;i<times.length;i++)if(times[i]!==times[i-1]+step[task.interval])
        fail('CHUNK_GAP_OR_DUPLICATE:'+key);
      if(last!==null&&times[0]!==last+step[task.interval])fail('CROSS_CHUNK_GAP_OR_DUPLICATE:'+key);
      last=times.at(-1);rowsTotal+=rows.length;bytesTotal+=bytes.length;
    }
    if(task.status!=='COMPLETE')fail('TASK_NOT_COMPLETE:'+key+':'+task.status);
  }
  return {rowsTotal,bytesTotal};
}

const first=await runCollector(interruptAt);
if(!first.killed||first.signal!=='SIGKILL')
  fail('PROCESS_NOT_INTERRUPTED_AFTER_COMMITTED_CHUNKS:'+JSON.stringify({code:first.code,signal:first.signal}));
const before=JSON.parse(await readFile(manifestPath,'utf8'));
const beforeChunks=getChunks(before);
if(beforeChunks.length<interruptAt)fail('TOO_FEW_CHECKPOINTS_BEFORE_INTERRUPT:'+beforeChunks.length);
const symbolsBefore=[...new Set(beforeChunks.map(chunk=>chunk.symbol))];
const intervalsBefore=[...new Set(beforeChunks.map(chunk=>chunk.interval))];
if(symbolsBefore.length<2||intervalsBefore.length<3)
  fail('CHECKPOINTS_NOT_SPANNING_MULTIPLE_SYMBOLS_AND_INTERVALS');
const oldHashes=new Map(beforeChunks.map(chunk=>[chunk.file,chunk.sha256]));
const requestsBefore=Number(before.stats.requests||0);

const resumed=await runCollector();
if(resumed.code!==0||resumed.signal!==null)
  fail('RESUMED_LIVE_COLLECTION_FAILED:'+JSON.stringify({code:resumed.code,signal:resumed.signal,stderr:resumed.stderr.slice(-3000)}));
const after=JSON.parse(await readFile(manifestPath,'utf8'));
if(Number(after.stats.chunksReused)<beforeChunks.length)
  fail('OLD_CHECKPOINTS_NOT_REUSED:'+after.stats.chunksReused);
for(const [file,digest] of oldHashes){
  const record=getChunks(after).find(chunk=>chunk.file===file);
  if(!record||record.sha256!==digest)fail('OLD_CHUNK_REWRITTEN:'+file);
}
const verified=await verifyChunks(after);
const finalChunks=getChunks(after);
const requestDelta=Number(after.stats.requests||0)-requestsBefore;
const pendingChunks=finalChunks.length-beforeChunks.length;
if(requestDelta<pendingChunks)fail('REQUEST_DELTA_TOO_LOW_FOR_UNFINISHED_CHUNKS');
const report={
  schema:'RADARX_REAL_BINANCE_RESUMABLE_INTERRUPTION_ACCEPTANCE_V1',
  status:'PASS',
  source:'https://data-api.binance.vision/api/v3/klines',
  symbols,intervals,
  start_time:startTime,start_time_iso:new Date(startTime).toISOString(),
  end_time:endTime,end_time_iso:new Date(endTime).toISOString(),
  page_limit:pageLimit,chunk_pages:chunkPages,
  interrupt_signal:first.signal,
  committed_chunks_before_interrupt:beforeChunks.length,
  symbols_committed_before_interrupt:symbolsBefore,
  intervals_committed_before_interrupt:intervalsBefore,
  requests_before_resume:requestsBefore,
  requests_after_resume:Number(after.stats.requests||0),
  requests_during_resume:requestDelta,
  verified_reused_chunks:Number(after.stats.chunksReused),
  total_chunks:finalChunks.length,total_candles:verified.rowsTotal,
  raw_chunk_bytes:verified.bytesTotal,retries:Number(after.stats.retries||0),
  holdout:'LOCKED_NOT_ACCESSED',generated_at:new Date().toISOString()
};
await writeFile(reportPath,JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report,null,2));
