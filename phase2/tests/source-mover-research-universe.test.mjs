import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isDirectionalResearchBaseAsset,
  selectMatchedResearchControls,
  RESEARCH_CONTROL_POLICY
} from '../core/source-mover-research-universe.mjs';

const coin=(symbol,baseAsset,quoteVolume24h,monthlyReturnPct=0,dailyHistoryCandles=75)=>({
  symbol,baseAsset,quoteVolume24h,monthlyReturnPct,dailyCandlesAvailable:dailyHistoryCandles
});

test('stablecoins, USD earn receipts, tokenized securities and leveraged tokens are not directional controls',()=>{
  for(const base of ['XUSD','RLUSD','U','BFUSD','USDT','USDC','RWUSD','LDUSDT','KSTRB','RE','AVGOB','SPCXB','BTCUP','ETHDOWN','SOL3L'])
    assert.equal(isDirectionalResearchBaseAsset(base),false,base);
  for(const base of ['BTC','ETH','EUL','GNS','ACE','INIT','ALGO'])
    assert.equal(isDirectionalResearchBaseAsset(base),true,base);
});

test('matched controls require 45 daily candles, directional crypto, volume floor and a bounded ±10% monthly return',()=>{
  const selected=selectMatchedResearchControls([
    coin('GOODAUSDT','GOODA',1_000_000,0,75),
    coin('GOODBUSDT','GOODB',1_300_000,4.9,72),
    coin('NEWUSDT','NEW',1_100_000,0,44),
    coin('STABLEUSDT','XUSD',1_050_000,0,75),
    coin('PLATFORMUSDT','RWUSD',1_050_000,0,75),
    coin('LOWQVUSDT','LOWQV',100_000,0,75),
    coin('MOVERUSDT','MOVER',1_050_000,11,75),
    coin('DUMPUSDT','DUMP',1_050_000,-11,75),
    coin('CANDIDATEUSDT','CANDIDATE',1_050_000,0,75)
  ],{
    excludedSymbols:['CANDIDATEUSDT'],
    targetQuoteVolume:1_050_000,
    maxControls:24
  });
  assert.deepEqual(selected.map(x=>x.symbol),['GOODAUSDT','GOODBUSDT']);
});

test('control sample cap and documented policy are fixed',()=>{
  const coins=Array.from({length:30},(_,index)=>
    coin('ALT'+String(index).padStart(2,'0')+'USDT','ALT'+String(index).padStart(2,'0'),1_000_000+index*1000,0,75)
  );
  const selected=selectMatchedResearchControls(coins,{maxControls:RESEARCH_CONTROL_POLICY.max_controls});
  assert.equal(selected.length,24);
  assert.equal(RESEARCH_CONTROL_POLICY.min_daily_history_candles,45);
  assert.equal(RESEARCH_CONTROL_POLICY.min_monthly_return_pct,-10);
  assert.equal(RESEARCH_CONTROL_POLICY.max_monthly_return_pct,10);
  assert.equal(RESEARCH_CONTROL_POLICY.min_quote_volume_usdt,750_000);
});
