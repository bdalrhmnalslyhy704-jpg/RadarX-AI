const STABLE_BASE_ASSETS=new Set([
  'USDT','USDC','FDUSD','TUSD','BUSD','USDP','DAI','USDE','USDS','USD1',
  'EUR','EURI','AEUR','TRY','BRL','BIDR','IDRT','UAH','RUB','GBP','AUD',
  'BTCB','WBTC','WETH','WBETH','BETH',
  // Binance dollar-pegged/earn-style assets are not directional altcoin controls.
  'XUSD','RLUSD','U','BFUSD'
]);
const NON_CRYPTO_BASE_ASSETS=new Set([
  'KSTRB','RE',
  // Binance Earn balance/receipt products rather than comparable public altcoins.
  'RWUSD','LDUSDT','AVGOB','SPCXB'
]);

export function isDirectionalResearchBaseAsset(baseAsset){
  const base=String(baseAsset??'').trim().toUpperCase();
  if(!base||STABLE_BASE_ASSETS.has(base)||NON_CRYPTO_BASE_ASSETS.has(base))return false;
  if(/(UP|DOWN|BULL|BEAR|[2356]L|[2356]S)$/.test(base))return false;
  return true;
}

export function selectMatchedResearchControls(coins,{
  excludedSymbols=[],
  targetQuoteVolume=750_000,
  minQuoteVolume=750_000,
  minMonthlyReturnPct=-10,
  maxMonthlyReturnPct=10,
  minDailyHistoryCandles=45,
  maxControls=24
}={}){
  const excluded=new Set((excludedSymbols instanceof Set?[...excludedSymbols]:excludedSymbols)
    .map(value=>String(value).trim().toUpperCase()));
  const target=Number(targetQuoteVolume);
  const qvTarget=Number.isFinite(target)&&target>0?target:minQuoteVolume;
  const selected=(Array.isArray(coins)?coins:[]).filter(row=>{
    const base=String(row?.baseAsset??'').trim().toUpperCase();
    const symbol=String(row?.symbol??'').trim().toUpperCase();
    const qv=Number(row?.quoteVolume24h);
    const monthly=Number(row?.monthlyReturnPct);
    const age=Number(row?.dailyCandlesAvailable);
    return symbol&&!excluded.has(symbol)&&isDirectionalResearchBaseAsset(base)&&
      Number.isFinite(qv)&&qv>=minQuoteVolume&&
      Number.isFinite(monthly)&&monthly>=minMonthlyReturnPct&&monthly<=maxMonthlyReturnPct&&
      Number.isFinite(age)&&age>=minDailyHistoryCandles;
  });
  selected.sort((a,b)=>
    Math.abs(Math.log10(Math.max(1,Number(a.quoteVolume24h)))-Math.log10(qvTarget))-
    Math.abs(Math.log10(Math.max(1,Number(b.quoteVolume24h)))-Math.log10(qvTarget))
  );
  return selected.slice(0,Math.max(0,Math.trunc(Number(maxControls)||0)));
}

export const RESEARCH_CONTROL_POLICY=Object.freeze({
  quote_asset:'USDT',
  min_quote_volume_usdt:750_000,
  monthly_return_pct_min:-10,
  monthly_return_pct_max:10,
  min_daily_history_candles:45,
  max_controls:24,
  exclude_stable_and_usd_yield_products:true,
  exclude_tokenized_securities:true,
  exclude_leveraged_tokens:true,
  match_quote_volume_to_candidate_median:true
});
