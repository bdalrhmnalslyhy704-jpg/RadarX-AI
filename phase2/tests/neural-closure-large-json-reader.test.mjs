import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {readJsonObjectArrayStreaming} from '../core/neural-closure-large-json-reader.mjs';

function serializeDataset(metadata,rows){
  const header=JSON.stringify(metadata,null,2);
  return header.slice(0,-1)+',\n  "rows": [\n'+
    rows.map(row=>'    '+JSON.stringify(row)).join(',\n')+
    '\n  ]\n}\n';
}

test('large JSON rows are parsed across tiny UTF-8 chunks without changing values or file hash',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'radarx-stream-reader-'));
  const file=join(directory,'dataset.json');
  const metadata={
    schema:'RADARX_TEST_DATASET_V1',
    note:'A quoted marker: ",\\ and Arabic موجة 🚀',
    universe:{symbols:['BTCUSDT','ETHUSDT'],tags:['x','y']}
  };
  const rows=[
    {id:'BTCUSDT:1',nested:{values:[1,2,{ok:true}]},note:'قيمة "مقتبسة"'},
    {id:'ETHUSDT:2',features:[[0.1,0.2],[0.3]],text:'line1\nline2\\tail'}
  ];
  const json=serializeDataset(metadata,rows);
  try{
    await writeFile(file,json,'utf8');
    const result=await readJsonObjectArrayStreaming(file,{highWaterMark:7});
    assert.deepEqual(result.metadata,metadata);
    assert.deepEqual(result.rows,rows);
    assert.equal(result.rowCount,rows.length);
    assert.equal(result.fileSha256,createHash('sha256').update(json).digest('hex'));
  }finally{
    await rm(directory,{recursive:true,force:true});
  }
});

test('empty final arrays are accepted and malformed trailing commas are rejected',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'radarx-stream-reader-'));
  const file=join(directory,'dataset.json');
  try{
    await writeFile(file,serializeDataset({schema:'EMPTY'},[]),'utf8');
    const empty=await readJsonObjectArrayStreaming(file,{highWaterMark:3});
    assert.deepEqual(empty.rows,[]);
    await writeFile(file,'{\n  "schema": "BAD",\n  "rows": [\n    {"id":1},\n  ]\n}\n','utf8');
    await assert.rejects(readJsonObjectArrayStreaming(file),/TRAILING_ARRAY_COMMA/);
  }finally{
    await rm(directory,{recursive:true,force:true});
  }
});

test('neural trainer uses the streaming reader instead of Buffer.toString for the full dataset',async()=>{
  const trainer=await readFile(new URL('../tools/train-neural-closure-models.mjs',import.meta.url),'utf8');
  assert.match(trainer,/readJsonObjectArrayStreaming/);
  assert.doesNotMatch(trainer,/inputBytes\.toString\(['"]utf8['"]\)/);
  assert.doesNotMatch(trainer,/let inputBytes=await readFile\(inputPath\)/);
});
