#!/usr/bin/env node
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {collectResumableKlines} from '../core/neural-closure-resumable-collector.mjs';

const args={
  symbolsFile:'artifacts/neural-closure/symbols.json',
  outputDir:'artifacts/neural-closure/resumable-raw',
  manifest:'artifacts/neural-closure/collection-manifest.json',
  intervals:'1m,5m,15m',startTime:null,endTime:null,
  pageLimit:1000,chunkPages:1,maxRetries:6
};
const numeric=new Set(['startTime','endTime','pageLimit','chunkPages','maxRetries','stopAfterChunks']);
const strings=new Set(['symbolsFile','outputDir','manifest','intervals']);
for(let i=2;i<process.argv.length;i++){
  const token=process.argv[i];
  if(!token.startsWith('--'))throw new Error('ARGUMENT_INVALID:'+token);
  const key=token.slice(2),value=process.argv[++i];
  if(value===undefined||value.startsWith('--'))throw new Error('ARGUMENT_VALUE_MISSING:'+key);
  if(strings.has(key))args[key]=value;
  else if(numeric.has(key))args[key]=Number(value);
  else throw new Error('UNKNOWN_ARGUMENT:'+key);
}
if(!Number.isSafeInteger(args.startTime)||!Number.isSafeInteger(args.endTime))
  throw new Error('START_AND_END_TIME_REQUIRED_AS_UNIX_MILLISECONDS');
const symbols=JSON.parse(await readFile(resolve(args.symbolsFile),'utf8'));
if(!Array.isArray(symbols)||symbols.some(symbol=>typeof symbol!=='string'))
  throw new Error('SYMBOLS_FILE_MUST_BE_JSON_STRING_ARRAY');
const result=await collectResumableKlines({
  symbols,intervals:args.intervals.split(',').map(value=>value.trim()),
  startTime:args.startTime,endTime:args.endTime,
  outputDir:resolve(args.outputDir),manifestPath:resolve(args.manifest),
  pageLimit:args.pageLimit,chunkPages:args.chunkPages,maxRetries:args.maxRetries,
  stopAfterChunks:args.stopAfterChunks===undefined?Infinity:args.stopAfterChunks,
  onProgress:progress=>console.log(JSON.stringify({event:'COLLECTION_CHUNK_COMMITTED',...progress}))
});
console.log(JSON.stringify({
  status:result.status,completed_this_run:result.completedThisRun,
  reused_this_run:result.reusedThisRun,
  task_count:Object.keys(result.manifest.tasks).length,
  stats:result.manifest.stats
},null,2));
