import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isDirectionalResearchBaseAsset,
  selectMatchedResearchControls,
  RESEARCH_CONTROL_POLICY,
  selectIndependentResearchControls,
  selectDeterministicRandomControlAnchor,
  selectDeterministicRandomControlAnchors,
  INDEPENDENT_RESEARCH_CONTROL_POLICY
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
  assert.equal(RESEARCH_CONTROL_POLICY.monthly_return_pct_min,-10);
  assert.equal(RESEARCH_CONTROL_POLICY.monthly_return_pct_max,10);
  assert.equal(RESEARCH_CONTROL_POLICY.min_quote_volume_usdt,750_000);
});


test('independent control selection never filters symbols by realized monthly return', () => {
  const rows = [
    coin('WINNERUSDT','WINNER',1_000_000,80,90),
    coin('LOSERUSDT','LOSER',1_000_000,-55,90),
    coin('FLATUSDT','FLAT',1_020_000,0,90),
    coin('EXCLUDEUSDT','EXCLUDE',1_000_000,2,90),
    coin('LOWQVUSDT','LOWQV',100_000,0,90),
    coin('SHORTUSDT','SHORT',1_000_000,0,20),
    coin('USDUSDT','USDC',1_000_000,0,90)
  ];
  const selected = selectIndependentResearchControls(rows, {
    excludedSymbols:['EXCLUDEUSDT'], targetQuoteVolume:1_000_000,
    minQuoteVolume:750_000, minDailyHistoryCandles:45,
    maxControls:24, seed:'CONTROL-SEED-1'
  });
  const symbols = selected.map(row=>row.symbol);
  assert.ok(symbols.includes('WINNERUSDT'));
  assert.ok(symbols.includes('LOSERUSDT'));
  assert.ok(!symbols.includes('EXCLUDEUSDT'));
  assert.ok(!symbols.includes('LOWQVUSDT'));
  assert.ok(!symbols.includes('SHORTUSDT'));
  assert.ok(!symbols.includes('USDUSDT'));
  assert.equal(INDEPENDENT_RESEARCH_CONTROL_POLICY.monthly_return_filter_applied,false);
});

test('random-time control anchor is deterministic and its index ignores candle prices', () => {
  const candles = Array.from({length:120},(_,index)=>({
    openTime:index*60*60_000, closeTime:(index+1)*60*60_000-1,
    open:100,high:101,low:99,close:100
  }));
  const changedPrices = candles.map((row,index)=>({
    ...row,open:100+index*0.01,high:102+index*0.02,
    low:98+index*0.01,close:101+index*0.015
  }));
  const first = selectDeterministicRandomControlAnchor(candles,{symbol:'ALTUSDT',seed:'FIXED-SEED'});
  const second = selectDeterministicRandomControlAnchor(changedPrices,{symbol:'ALTUSDT',seed:'FIXED-SEED'});
  assert.equal(first.anchorSelectionType,'DETERMINISTIC_RANDOM_TIME');
  assert.equal(first.index,second.index);
  assert.equal(first.at,second.at);
  assert.ok(first.index>=24&&first.index<120-24);
  assert.equal(first.diagnostics.anchor_time_selected_without_price_inputs,true);
});

test('random-time control label is computed only after the independent timestamp selection', () => {
  const baseline = Array.from({length:120},(_,index)=>({
    openTime:index*60*60_000, closeTime:(index+1)*60*60_000-1,
    open:100,high:101,low:99,close:100
  }));
  const selected = selectDeterministicRandomControlAnchor(baseline,{symbol:'MOVEUSDT',seed:'POST-LABEL-SEED'});
  const positive = baseline.map(row=>({...row}));
  const i = selected.index;
  positive[i] = {...positive[i],open:104.8,high:106,low:104,close:105};
  for(let k=i+1;k<=i+24;k++) positive[k] = {
    ...positive[k],open:105,high:114,low:105,close:113
  };
  const labeled = selectDeterministicRandomControlAnchor(positive,{symbol:'MOVEUSDT',seed:'POST-LABEL-SEED'});
  assert.equal(labeled.index,selected.index);
  assert.equal(labeled.at,selected.at);
  assert.equal(labeled.marker,'FIRST_4PCT_RANGE_BREAK_WITH_8PCT_24H_FOLLOW_THROUGH');
  assert.ok(labeled.follow>=8);
});

test('independent matched control policy expands to 100 symbols without monthly-return filtering', () => {
  const rows = Array.from({length:150},(_,index) => {
    const base = 'ALT' + String(index).padStart(3,'0');
    return coin(base + 'USDT',base,750_000 + index * 1_000,index % 2 ? -75 : 65,90);
  });
  const selected = selectIndependentResearchControls(rows,{
    targetQuoteVolume:825_000,minQuoteVolume:750_000,
    minDailyHistoryCandles:45,maxControls:INDEPENDENT_RESEARCH_CONTROL_POLICY.max_controls,
    seed:'EXPANDED-100-CONTROLS'
  });
  assert.equal(INDEPENDENT_RESEARCH_CONTROL_POLICY.max_controls,100);
  assert.equal(INDEPENDENT_RESEARCH_CONTROL_POLICY.random_time_anchors_per_symbol,10);
  assert.equal(INDEPENDENT_RESEARCH_CONTROL_POLICY.random_time_anchors_per_control_symbol,10);
  assert.equal(selected.length,100);
  assert.equal(new Set(selected.map(row=>row.symbol)).size,100);
  assert.ok(selected.some(row=>row.monthlyReturnPct===65));
  assert.ok(selected.some(row=>row.monthlyReturnPct===-75));
});


test('independent controls reject bStocks tokenized equities even when volume and history qualify',()=>{
  const selected=selectIndependentResearchControls([
    coin('BMNRBUSDT','BMNRB',2_000_000,-35,90),
    coin('HOODBUSDT','HOODB',1_900_000,20,90),
    coin('INTCBUSDT','INTCB',1_800_000,-10,90),
    coin('CRYPTUSDT','CRYPT',1_700_000,50,90),
    coin('BLOCKUSDT','BLOCK',1_600_000,-50,90)
  ],{targetQuoteVolume:1_800_000,maxControls:100,seed:'BSTOCK-EXCLUSION'});
  assert.deepEqual(new Set(selected.map(row=>row.symbol)),new Set(['CRYPTUSDT','BLOCKUSDT']));
});

test('multiple random-time control anchors are deterministic, price-blind and non-overlapping',()=>{
  const candles=Array.from({length:500},(_,index)=>({
    openTime:index*60*60_000,closeTime:(index+1)*60*60_000-1,
    open:100,high:101,low:99,close:100
  }));
  const changed=candles.map((row,index)=>({
    ...row,open:90+index*.03,high:92+index*.03,low:89+index*.03,close:91+index*.03
  }));
  const first=selectDeterministicRandomControlAnchors(candles,{
    symbol:'TRXUSDT',seed:'MULTI-ANCHOR-SEED',maxAnchors:5
  });
  const second=selectDeterministicRandomControlAnchors(changed,{
    symbol:'TRXUSDT',seed:'MULTI-ANCHOR-SEED',maxAnchors:5
  });
  assert.equal(first.length,5);
  assert.deepEqual(first.map(row=>row.at),second.map(row=>row.at));
  for(let i=0;i<first.length;i++){
    assert.equal(first[i].anchorSelectionType,'DETERMINISTIC_RANDOM_TIME');
    assert.equal(first[i].diagnostics.contiguous_window_verified,true);
    assert.equal(first[i].diagnostics.anchor_time_selected_without_price_inputs,true);
    if(i>0) assert.ok(first[i].index-first[i-1].index>=49);
  }
});

test('multiple control anchors do not bridge an hourly data gap',()=>{
  const candles=Array.from({length:500},(_,index)=>({
    openTime:index*60*60_000,closeTime:(index+1)*60*60_000-1,
    open:100,high:101,low:99,close:100
  }));
  candles.splice(250,1);
  const selected=selectDeterministicRandomControlAnchors(candles,{
    symbol:'GAPFREEUSDT',seed:'GAP-FREE-ANCHOR',maxAnchors:6
  });
  assert.ok(selected.length>=4);
  for(const anchor of selected){
    assert.equal(anchor.diagnostics.contiguous_window_verified,true);
    const selectedOpenTime=anchor.diagnostics.selected_open_time;
    for(let at=selectedOpenTime-24*60*60_000;at<=selectedOpenTime+24*60*60_000;at+=60*60_000)
      assert.ok(candles.some(row=>row.openTime===at),'missing hourly candle at '+at);
  }
});
