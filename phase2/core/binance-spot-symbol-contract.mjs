/**
 * Canonical validation for Binance Spot USDT symbols.
 *
 * Binance exchangeInfo is the authoritative symbol list. Keep the accepted
 * alphabet aligned with the archive guardian, which permits underscore and
 * hyphen characters in official market identifiers.
 */
export const BINANCE_SPOT_USDT_SYMBOL_PATTERN = /^[\\p{L}\\p{N}][\\p{L}\\p{N}_-]{0,31}USDT$/u/;

export function normalizeBinanceSpotUsdtSymbol(value) {
  if (value === null || value === undefined) return null;
  const normalized = String(value).trim().toUpperCase();
  return BINANCE_SPOT_USDT_SYMBOL_PATTERN.test(normalized) ? normalized : null;
}
