# EULUSDT historical early-watch replay — 2026-11-30

Status: historical research replay only. No production promotion, no live orders, no profitability claim.

## Reproducibility

- Experiment branch: `experiment/build224-eul-low-volume-watch-priority-20261130`
- Replay script: `phase2/tools/eul-historical-pre-move-replay.mjs`
- Replay workflow: [Build224 EUL historical early-watch replay](https://github.com/bdalrhmnalslyhy704-jpg/RadarX-AI/actions/runs/46433084233)
- Data source: Binance public Spot REST klines.
- Raw normalized replay SHA-256: `0e54a6ddad35b35339871c647e72bc917ab6dbe77985ffc1c0212a72016bd272`
- Retrieved 1,771 EUL 1m candles, 207 EUL 15m candles, and 207 BTC 15m candles; all three windows passed exact interval continuity checks with no missing bars.
- Focused scanner validation: [58/58 tests passed](https://github.com/bdalrhmnalslyhy704-jpg/RadarX-AI/actions/runs/46433084264).
- EUL 1m coverage: 2026-11-28 20:00 UTC through 2026-11-30 01:30 UTC.
- EUL/BTC 15m coverage: 2026-11-27 22:00 UTC through 2026-11-30 01:30 UTC.
- The replay uses completed candles only and verifies exact one-minute/fifteen-minute candle continuity over each requested interval. Rolling 24h quote volume and trade count are reconstructed at minute boundaries from the preceding 1,440 closed one-minute candles; activity baselines are separated by 60 seconds. This is minute-aligned, not sub-minute ticker precision.

## Observed results

The event onset reference is 2026-11-30 00:00 UTC. The historical market summary reports that EUL/USDT opened that hour near 0.686, while the first hour reached 0.950 and traded approximately $3.46M. The minute replay subsequently records 0.807 at 00:07 UTC, a 17.64% move from 0.686.

### First low-volume activity signal

At 2026-11-29 22:10 UTC, the reconstructed rolling 24h EUL quote turnover was $343,450.94, within the new $300k–$750k low-volume watch band. Price was 0.676, about 1.46% below the 0.686 onset reference. The activity detector produced:

- Activity score: 20
- Volume acceleration: 5.48×
- Trade-count acceleration: 6.00×

This is 1 hour 50 minutes before the 00:00 UTC event-onset reference. There were 28 qualifying minute-level activity observations before onset in the replay window.

### First WATCH_EARLY row after the activity observation

At 2026-11-29 23:30 UTC:

- Price: 0.673
- Reconstructed rolling 24h quote turnover: $339,523.33
- Pre-Move score: 64.7
- Session return: -0.15%; one-hour return: -0.15%
- The watch builder returned a `WATCH_EARLY` row with `actionable=false` and `alert_eligible=false`.

The recorded reasons included `BELOW_MIN_QUOTE_VOLUME`, `LOW_LIQUIDITY`, and missing volume/trade/buy-flow/price-window confirmation. This is a monitor-only near-miss, not an entry signal.

### Stronger buyer-absorption observation

At 2026-11-29 23:45 UTC:

- Price: 0.684
- Reconstructed rolling 24h quote turnover: $343,223.84
- Pre-Move score: 72.5
- Session return: +1.48%; one-hour return: +1.63%
- Taker-buy ratio: 0.770; taker-buy acceleration: +0.400
- Mean close location: 0.725; structure: 55.99; buying pressure: 100

With no historical order-book snapshot, the strict replay retained a low-liquidity watch-only row and did not assign the special `STRONG_BUYER_ABSORPTION_MONITOR_ONLY` flag. A counterfactual run with book quality set to 65 does produce that special flag, but this is explicitly unverified and is not counted as a historical detection.

## What this demonstrates

1. EUL's one-minute market data contained a low-volume activity signal at 22:10 UTC, before the large price move.
2. The amended ranker reserves one of its two existing activity-priority slots for a qualified 300k–750k USDT pair, so EUL would be eligible for that deep-scan slot if it was present in the historical Spot universe and its reconstructed signal was observed by the scan.
3. The point-in-time candle replay produces a watch-only row at 23:30 UTC, 30 minutes before the event-onset reference.
4. At 23:45 UTC, candle flow strengthens further. A special buyer-absorption label depends on an unavailable historical liquidity-quality/order-book snapshot.

## What remains unproven

- The exact live full-market universe and competing activity candidates at each historical scan cycle were not reconstructed. Therefore the replay does not prove the historical scanner actually selected EUL in real time.
- Historical bid/ask depth and the liquidity-quality score are not present in Binance klines. The special buyer-absorption flag at 23:45 is counterfactual only.
- The reconstructed 24h ticker values are minute-aligned from closed candles, not exact sub-minute ticker snapshots.
- This is a specific EUL case study, not evidence of general recall, profitability, or model superiority.
- The Smart Trader fixed training cohort did not include EUL; this replay does not validate that ML model.
- The change remains on an isolated experiment branch. It has not been merged or deployed.

## Engineering validation

- Focused scanner suite: 58 tests passed, 0 failed.
- Historical replay job: syntax check, Binance candle retrieval, replay and artifact upload all succeeded.
- The new low-volume priority test proves that a qualified EUL-like symbol can take the reserved deep-scan slot without enlarging the scan batch.
- Entry liquidity policy remains unchanged at 750,000 USDT. Low-volume rows stay monitor-only; paper trading only; real-order execution remains disabled.
