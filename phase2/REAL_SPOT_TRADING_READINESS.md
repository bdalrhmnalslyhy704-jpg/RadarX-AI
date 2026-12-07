# Build 224 — Real Binance Spot readiness and controlled activation

This document describes the existing server-side Binance Spot execution controller and the conditions required before it may submit a real Mainnet order. It is not a profit guarantee or a reason to bypass the evidence gates.

## What the controller already does

- Uses signed Binance Spot REST requests only. The origin allowlist is limited to Binance Spot Mainnet and Spot Testnet.
- Uses client-generated order IDs, persists an order intent before submission, and reconciles uncertain POST results instead of retrying a possibly accepted order.
- Enters only on fresh closed-candle USDT Spot candidates that pass strict early-setup, no-chase, buyer-flow, volume, activity, and relative-strength gates.
- Limits the configured order size to 6–25 USDT, the daily realized-loss cap to 1–5 USDT, one open position, and two entries per UTC day.
- Attaches an exchange-side OCO protection order after a confirmed buy: default stop loss 2% and take profit 3%.
- Halts new entries when the kill switch or a risk limit is reached. An existing live order or protected position remains identified as live while the controller reconciles it.

A manual `POST /api/adaptive-trader/scan` requests a market scan. It is not a buy-order endpoint. When Mainnet is enabled and every gate is satisfied, the server worker may select and execute a candidate automatically after its scan.

## Required Mainnet secrets and environment

Set these only in the DHDTech service's private environment/secret manager. Never paste them into a chat, issue, commit, APK, or log.

| Name | Required value |
|---|---|
| `RADARX_ADAPTIVE_TRADER_LIVE_ENABLED` | `true` |
| `RADARX_ADAPTIVE_TRADER_NETWORK` | `LIVE` |
| `BINANCE_SPOT_API_KEY` | Restricted Binance API key |
| `BINANCE_SPOT_API_SECRET` | Matching secret |
| `RADARX_ADAPTIVE_TRADER_MAX_ORDER_USDT` | Number from `6` through `25` |
| `RADARX_ADAPTIVE_TRADER_DAILY_LOSS_LIMIT_USDT` | Number from `1` through `5` |
| `RADARX_ADAPTIVE_TRADER_LIVE_CONFIRMATION` | Exact string `RADARX_SPOT_LIVE_TRADING_CONFIRMED` |
| `RADARX_ADAPTIVE_TRADER_KILL_SWITCH` | Set `true` to block new entries; remove or set `false` only after review |

The controller remains blocked even when these settings are present unless the paper and neural gates below pass.

## Binance API key restrictions

Create a Spot-only key with:
- Spot trading enabled.
- Withdrawals disabled.
- Futures disabled.
- Margin disabled.
- IP restriction enabled and restricted to the actual, verified DHDTech outbound IP address(es).

Do not enable universal transfers, withdrawals, margin, futures, or any other permission the controller does not need. Do not use a key that is not IP restricted. DHDTech's outbound IP must be confirmed by the hosting provider before adding an IP allowlist.

## Evidence gates before Mainnet

1. **Deployment identity:** DHDTech must report the exact Build 224 commit and matching source fingerprint, not just the display label “Build 224”.
2. **Market data:** Binance public Spot data must be fresh, the eligible USDT universe must be swept without silently truncating candidates, and no HTTP 451 or stale-cache substitution may be hidden.
3. **Paper trading:** at least 100 recent, resolved paper trades from fresh market data; win rate at least 55%; positive net PnL after fees; and a complete mark-to-market equity curve showing maximum drawdown no more than 8%. Missing equity observations invalidate the gate.
4. **Neural models:** V5 and temporal TCN must be actually selected, calibrated, probability-ready, and pass their independent validation and untouched holdout checks. Merely training or exporting a model is not sufficient.
5. **Paired PnL proof:** the temporal model must beat the matching Logistic strategy on paired out-of-sample trades, with at least 100 paired samples, at least 20 independent UTC-day blocks, positive 95% lower confidence bound, one-sided p-value no greater than 0.05, at least 5,000 bootstrap iterations, and round-trip cost of at least 30 bps.

If any gate is absent, Mainnet order submission must remain blocked. Do not weaken the thresholds to make the status turn green.

## Recommended validation sequence

1. Prove the DHDTech deployment commit and fingerprint.
2. Run the complete Spot data and background-worker acceptance checks.
3. Configure a separate Binance Spot Testnet key and run the controller's order, OCO, cancellation/reconciliation, and kill-switch tests on Testnet.
4. Collect the required fresh Paper trade and mark-to-market evidence.
5. Re-run the frozen neural/Logistic comparison without opening or reusing locked holdout data.
6. Only after every gate is green, set the Mainnet secrets/environment above and run the signed API-permission preflight.

The Testnet key and Mainnet key must be separate. The Mainnet key must not be installed until the Mainnet evidence gates are complete.
