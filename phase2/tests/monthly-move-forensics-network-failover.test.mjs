import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const sourceUrl=new URL('../tools/monthly-move-forensics.mjs',import.meta.url);

test('Binance host failover freezes the preferred host for each retry attempt',async()=>{
  const source=await readFile(sourceUrl,'utf8');
  assert.match(source,/const preferredHost=\(requests\+attempt\)%HOSTS\.length/);
  assert.match(source,/const hi=\(preferredHost\+off\)%HOSTS\.length/);
  assert.doesNotMatch(source,/const hi=\(requests\+attempt\+off\)%HOSTS\.length/);
});

test('forensics acquisition errors preserve the affected symbol',async()=>{
  const source=await readFile(sourceUrl,'utf8');
  assert.match(source,/const input=list\[i\],symbol=typeof input==='string'\?input:/);
  assert.match(source,/\.\.\.\(symbol\?\{symbol:String\(symbol\)\}:\{\}\)/);
});
