import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {
  writeJsonObjectWithArrayStreaming,
  readJsonObjectArrayStreaming
} from '../core/neural-closure-json-writer.mjs';

test('large-array JSON writer and reader preserve metadata, rows and file hash',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'radarx-neural-json-stream-'));
  try{
    const path=join(directory,'dataset.json');
    const metadata={
      schema:'RADARX_STREAM_TEST_V1',
      source_commit_sha:'a'.repeat(40),
      counts:{rows:3,positive:1,negative:2},
      policy:{paper_trading:true,real_order_execution:false}
    };
    const rows=[
      {id:'row-1',target:1,features:{momentum:0.25},temporal_sequence:[[1,2],[3,4]]},
      {id:'row-2',target:0,features:{momentum:-0.15},note:'escaped\\nline'},
      {id:'row-3',target:0,features:{momentum:0},nested:{values:[1,2,3]}}
    ];
    await writeJsonObjectWithArrayStreaming(path,{...metadata,rows},'rows');
    const parsed=await readJsonObjectArrayStreaming(path,'rows');
    const fileBytes=await readFile(path);
    assert.deepEqual(parsed.metadata,metadata);
    assert.deepEqual(parsed.rows,rows);
    assert.equal(parsed.inputFileSha256,createHash('sha256').update(fileBytes).digest('hex'));
    assert.equal(parsed.streamed,true);
  }finally{
    await rm(directory,{recursive:true,force:true});
  }
});
