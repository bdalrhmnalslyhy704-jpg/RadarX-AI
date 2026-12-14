/**
 * Canonical validation for Binance Spot USDT symbols.
 *
 * Binance exchangeInfo is the authoritative symbol list. Keep the accepted
 * alphabet aligned with the archive guardian, which permits underscore and
 * hyphen characters in official market identifiers.
 */
export const BINANCE_SPOT_USDT_SYMBOL_PATTERN = /^[A-Z0-9][A-Z0-9_-]{0,31}USDT$/;

export function normalizeBinanceSpotUsdtSymbol(value) {
  if (value === null || value === undefined) return null;
  const normalized = String(value).trim().toUpperCase();
  return BINANCE_SPOT_USDT_SYMBOL_PATTERN.test(normalized) ? normalized : null;
}
