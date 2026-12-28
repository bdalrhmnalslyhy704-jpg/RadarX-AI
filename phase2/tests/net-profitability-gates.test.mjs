import test from 'node:test';
import assert from 'node:assert/strict';
import {hasPositiveNetProfitFactor,passesNetProfitabilityGates} from '../core/net-profitability-gates.mjs';

const good = {
  return_data_status: 'COMPLETE',
  trade_count: 40,
  win_rate_pct: 38,
  net_pnl_pct: 4.2,
  average_net_return_pct: 0.105,
  profit_factor: 1.34,
  gross_profit_pct: 12,
  gross_loss_pct: 8.95,
  max_drawdown_pct: 6.1
};

test('positive net expectancy and profit factor qualify without a minimum win-rate requirement', () => {
  assert.equal(hasPositiveNetProfitFactor(good), true);
  assert.equal(passesNetProfitabilityGates(good), true);
});

test('negative net PnL, non-positive expectancy, or profit factor at/below one fail', () => {
  assert.equal(passesNetProfitabilityGates({...good, net_pnl_pct: -0.1}), false);
  assert.equal(passesNetProfitabilityGates({...good, average_net_return_pct: 0}), false);
  assert.equal(passesNetProfitabilityGates({...good, profit_factor: 1}), false);
  assert.equal(passesNetProfitabilityGates({...good, profit_factor: 0.97}), false);
});

test('minimum sample support and drawdown remain hard gates', () => {
  assert.equal(passesNetProfitabilityGates({...good, trade_count: 19}), false);
  assert.equal(passesNetProfitabilityGates({...good, max_drawdown_pct: 8.01}), false);
});

test('zero-loss positive sample is represented as infinite PF and accepted explicitly', () => {
  const noLosses = {...good, profit_factor: null, gross_profit_pct: 4, gross_loss_pct: 0};
  assert.equal(hasPositiveNetProfitFactor(noLosses), true);
  assert.equal(passesNetProfitabilityGates(noLosses), true);
});

test('incomplete return data can never qualify', () => {
  assert.equal(passesNetProfitabilityGates({...good, return_data_status: 'OPEN_POSITIONS_REMAIN'}), false);
});
