import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {normalizeBinanceSpotUsdtSymbol} from '../core/binance-spot-symbol-contract.mjs';
import {writeRawSpotKlineArchive} from '../core/neural-closure-raw-archive.mjs';
import {verifyBinanceRawArchives} from '../core/neural-closure-archive-guardian.mjs';

test('Binance Spot USDT symbol contract normalizes official pair identifiers consistently',()=>{
  for(const symbol of ['BTCUSDT','1000SATSUSDT','AB-CDUSDT','AB_CDUSDT','币安人生USDT','牛来USDT']){
    assert.equal(normalizeBinanceSpotUsdtSymbol(symbol),symbol);
    assert.equal(normalizeBinanceSpotUsdtSymbol(symbol.toLowerCase()),symbol);
  }
});

test('Binance Spot USDT symbol contract rejects malformed or non-USDT identifiers',()=>{
  for(const symbol of [null,undefined,'','BTC/BUSD','BTCUSDC','BTCUSDT-PERP','BTC USDT','_USDT']){
    assert.equal(normalizeBinanceSpotUsdtSymbol(symbol),null);
  }
});

test('raw archive writer and archive guardian accept the same official symbol alphabet',async()=>{
  const archiveDirectory=await mkdtemp(join(tmpdir(),'radarx-raw-symbol-contract-'));
  try{
    for(const symbol of ['BTCUSDT','AB-CDUSDT','AB_CDUSDT','币安人生USDT','牛来USDT']){
      const record=await writeRawSpotKlineArchive({
        symbol,interval:'1m',rawRows:[],archiveDir:archiveDirectory
      });
      assert.equal(record.file,symbol+'.1m.json.gz');
      const verified=await verifyBinanceRawArchives({
        archiveDirectory,archiveRecords:[record],expectedCount:1
      });
      assert.equal(verified.verified_count,1);
      assert.equal(verified.total_rows,0);
    }
  }finally{
    await rm(archiveDirectory,{recursive:true,force:true});
  }
});
