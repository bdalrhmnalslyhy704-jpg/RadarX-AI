# EUL low-volume priority rotation validation — 2026-11-30

## Decision

**Research result: the new top-four low-volume activity rotation selected EUL once before the reference move in a minute-by-minute counterfactual replay. This is not proof that the live DHDTech scanner or phone notifications selected it at that time.**

No production promotion, merge, or deployment was performed. Real-order execution remains disabled.

## Code and CI

- Branch: `experiment/build224-eul-low-volume-watch-priority-20261130`
- Scanner implementation: `phase2/market/universe-scanner.mjs`
- Replay implementation: `phase2/tools/eul-full-market-competition-replay.mjs`
- Regression tests: `phase2/tests/market-radar.test.mjs`
- Code revision: `250a6d7d6980affe594ea8db1e88fa6149119ebb`
- Regression workflow: https://github.com/bdalrhmnalslyhy704-jpg/RadarX-AI/actions/runs/46455124812
- Historical replay workflow: https://github.com/bdalrhmnalslyhy704-jpg/RadarX-AI/actions/runs/46455124822

Regression result: **59 passed, 0 failed**. Historical replay and artifact upload completed successfully.

## Rotation policy

The reserved low-volume watch lane now rotates through the four strongest candidates that meet all of these conditions:

- Rolling 24h quote turnover is at least 300,000 USDT and below the independent 750,000 USDT entry floor.
- Activity score is at least 3.
- Volume acceleration is at least 1.35x.
- Trade-count acceleration is at least 1.30x.

The rotation cursor is independent of the alphabetical market cursor and is persisted only after a completed scan. If no qualified low-volume candidate exists, the cursor does not advance. The rotation does not increase the hosted eight-symbol deep-scan cap. Low-volume candidates remain monitor-only and cannot bypass entry liquidity, data-quality, order-book, or alert gates.

## EUL replay facts

- Event reference: 2026-11-30 00:00 UTC.
- Replay window: 2026-11-29 22:10–23:59 UTC, 110 minute-aligned observations.
- Current Binance Spot USDT universe at collection: 522 pairs; 504 directional/monitor candidates.
- Historical 1m candles: 780,153 downloaded; 503 candidates had history; one symbol (TTWOBUSDT) had no historical candles; zero fetch failures and zero ordering/integrity issues.
- EUL qualified for the activity-priority criteria in 27 of 110 observations.
- Its best rank among low-volume activity competitors was 4.
- Previous fixed top-rank selection: EUL selected in 0 observations.
- Counterfactual top-four rotation: EUL selected in 1 observation, at **2026-11-29 22:45 UTC**, price **0.673 USDT**. This is 75 minutes before the 00:00 UTC event-onset reference.
- Across the 110-observation replay, the rotating lane selected 73 distinct low-volume symbols.

## Important limitations

1. The replay treats each one-minute observation as one completed scan cycle. The production service's exact historical cycle timestamps and durable cursor value were not archived, so the selected minute is a policy simulation, not a reconstructed live scan.
2. Binance does not provide an archived point-in-time `exchangeInfo` snapshot through this replay. Current listed pairs are projected backward; delisted historical pairs cannot be recovered.
3. Rolling ticker volume and trade count are reconstructed from closed 1m candles, not exact sub-minute 24h ticker snapshots.
4. Historical order-book depth/liquidity-quality snapshots are unavailable. The replay cannot prove a strict `WATCH_EARLY` row, buyer-absorption label, phone notification, or eligible entry.
5. The Smart Trader fixed training cohort did not contain EUL. This experiment does not validate its ML prediction, profitability, or out-of-sample generalization.

## Next validation

Run the rotation and retention policy against multiple historical missed movers and complete market snapshots. Measure first deep-scan time, first watch-only time, missed/late events, candidate churn, duplicate scans, and CPU/deadline impact. Preserve the 750,000 USDT entry floor and keep all observations below that floor non-actionable.
