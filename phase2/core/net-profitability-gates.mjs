const finite = value => typeof value === 'number' && Number.isFinite(value);

export function hasPositiveNetProfitFactor(metrics) {
  if (!metrics || metrics.return_data_status !== 'COMPLETE' ||
      !Number.isFinite(metrics.win_rate_pct) || metrics.win_rate_pct < 0 || metrics.win_rate_pct > 100 ||
      !finite(metrics.net_pnl_pct) || metrics.net_pnl_pct <= 0 ||
      !finite(metrics.average_net_return_pct) || metrics.average_net_return_pct <= 0 ||
      !Number.isInteger(metrics.trade_count) || metrics.trade_count < 1) return false;
  if (finite(metrics.profit_factor)) return metrics.profit_factor > 1;
  return metrics.profit_factor === null && finite(metrics.gross_profit_pct) &&
    metrics.gross_profit_pct > 0 && metrics.gross_loss_pct === 0;
}

export function passesNetProfitabilityGates(metrics, {
  minimumTrades = 20,
  maximumDrawdownPct = 8
} = {}) {
  return Number.isInteger(minimumTrades) && minimumTrades >= 1 &&
    finite(maximumDrawdownPct) && maximumDrawdownPct > 0 &&
    metrics?.return_data_status === 'COMPLETE' &&
    Number.isInteger(metrics.trade_count) && metrics.trade_count >= minimumTrades &&
    hasPositiveNetProfitFactor(metrics) &&
    finite(metrics.max_drawdown_pct) && metrics.max_drawdown_pct >= 0 &&
    metrics.max_drawdown_pct <= maximumDrawdownPct;
}
