import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {readJsonObjectWithStreamingArray} from '../core/streaming-json-array-reader.mjs';

test('streams a large top-level rows array while preserving metadata before and after it',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'radarx-streaming-json-'));
  const path=join(directory,'dataset.json');
  try {
    const expected={
      schema:'RADARX_TEST_DATASET_V1',
      source_commit_sha:'a'.repeat(40),
      data_quality:{source:'BINANCE_OFFICIAL_PUBLIC_REST_ONLY',valid:true},
      rows:[
        {id:'BTCUSDT:1',symbol:'BTCUSDT',sequence:[[1,2],[3,4]],
          note:'UTF-8: صنعاء — commas, braces } and quotes " safely.'},
        {id:'ETHUSDT:2',symbol:'ETHUSDT',nested:{items:[{v:1},{v:2}]},active:true},
        {id:'SOLUSDT:3',symbol:'SOLUSDT',nullable:null,ratio:0.03125}
      ],
      universe:{maximum_symbols:100,selection:'TEST_AFTER_ROWS'}
    };
    const bytes=Buffer.from(JSON.stringify(expected,null,2)+'\\n','utf8');
    await writeFile(path,bytes);
    const result=await readJsonObjectWithStreamingArray(path,{highWaterMark:7});
    assert.deepEqual(result.document,expected);
    assert.equal(result.sha256,createHash('sha256').update(bytes).digest('hex'));
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
});

test('rejects a missing target array and non-object rows',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'radarx-streaming-json-invalid-'));
  const path=join(directory,'dataset.json');
  try {
    await writeFile(path,JSON.stringify({schema:'x',rows:[{id:'ok'},null]}));
    await assert.rejects(
      readJsonObjectWithStreamingArray(path,{highWaterMark:2}),
      /STREAMING_JSON_ROW_OBJECT_REQUIRED/
    );
    await writeFile(path,JSON.stringify({schema:'x',events:[]}));
    await assert.rejects(
      readJsonObjectWithStreamingArray(path,{arrayKey:'rows',highWaterMark:2}),
      /STREAMING_JSON_TARGET_ARRAY_MISSING/
    );
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
});

test('parses row strings and delimiters split across tiny UTF-8 chunks',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'radarx-streaming-json-chunks-'));
  const path=join(directory,'dataset.json');
  try {
    const expected={rows:[{id:'one',text:'€🌍, ] } \\ " quoted'}],tail:{ok:true}};
    await writeFile(path,JSON.stringify(expected));
    const result=await readJsonObjectWithStreamingArray(path,{highWaterMark:1});
    assert.deepEqual(result.document,expected);
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
});
