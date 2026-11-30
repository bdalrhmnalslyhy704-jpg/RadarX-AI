# RadarX Build 224 — Radar 8 mover replay audit
**Date:** 2026-11-30  
**Branch:** `experiment/build224-eul-low-volume-watch-priority-20261130`  
**Replay SHA:** `9668a33ccafc362bc3c7a1c4f244833464eb919c`  
**GitHub Actions run:** [46486616737](https://github.com/bdalrhmnalslyhy704-jpg/RadarX-AI/actions/runs/46486616737)

## Integrity result

- 27/27 unique user-supplied crypto Spot USDT candidates had reconstructed closed-candle histories.
- 36/36 event cases replayed completely: 27 screenshot-candidate cases and 9 controls; 0 failed or skipped cases.
- The source screenshot capture timestamp is unknown. Screenshot matches are reconstruction hypotheses, not exact labels or training rows.
- The 27 screenshot candidates were selected because they had shown large moves. They are therefore a positive-only, outcome-selected cohort and cannot estimate specificity.
- The control set includes 5 positive event anchors and only 4 negative fallback anchors. This is too small for a reliable false-positive estimate.

## Detector results against event anchors

| Measure | Broad watch candidate | Strict Radar 8 shadow gate |
|---|---:|---:|
| Cases with a pre-anchor candidate | 36/36 | 21/36 |
| True-positive event cases | 32 | 17 |
| False-positive event cases | 4 | 4 |
| False-negative event cases | 0 | 15 |
| True-negative event cases | 0 | 0 |
| Event precision | 88.89% | 80.95% |
| Positive-event recall | 100% | 53.13% |
| Negative-control false-positive rate | 100% | 100% |

By cohort, the strict gate detected 13/27 screenshot-candidate cases (48.15% recall); it detected 8/9 controls, including all 4 of the 4 negative fallback-anchor cases. The broad watch lane detected all 27 selected movers and all 9 controls.

**Detector decision: NO-GO.** The strict gate has zero observed specificity in this small negative cohort. The broad lane is even less selective. The precision values above are event-anchor metrics, not trade precision.

## Independent forward-outcome check at each first strict candidate

A second check used the replay dataset's 24-hour +5% moderate-move label from the first strict-candidate timestamp, instead of relying only on the external event-anchor label:

- 17/21 first strict candidates reached +5% within the following 24 hours.
- 4/21 did not reach +5% in that horizon.
- 7 of the 17 target-reaching cases recorded at least a 2% adverse excursion before the +5% target.
- One control labeled negative by the event-anchor policy (EWYBUSDT) nevertheless reached +5% within 24 hours after its strict candidate. This shows that the fallback event-anchor label is not interchangeable with a tradable forward-outcome label.
- These are descriptive 24-hour outcome counts, not a win rate, not net PnL, and not proof of a tradable signal. They do not enforce the project's required +3% before -2% within four hours.

## Why no accepted alerts or trades are claimed

This replay ran in `PRE_MOVE_CANDLE_ONLY_SHADOW` mode. Historical order-book depth and real push delivery were not replayed. The detector candidate flag is not an accepted push. The run recorded **0 accepted decisions**, **0 simulated notifications**, and `real_order_execution=false`.

The EUL isolated replay also found an early activity burst below the required 750,000 USDT 24-hour quote-volume floor. Its first activity signal at 22:10 UTC preceded the reference event by 110 minutes, but it was not actionable. When volume crossed the floor at 00:07 UTC, price had already advanced about 17.6%. The floor was not relaxed.

## Decision and next research work

1. Keep the 750,000 USDT actionable volume floor unchanged.
2. Do not promote the current broad or strict Radar 8 thresholds. This audit does not justify threshold tuning on the same outcome-selected cohort.
3. Add a larger, independently sampled, time-matched negative-control cohort before recalibrating/selecting gates. Controls must be selected without looking forward at their outcomes.
4. Rebuild an entry-time outcome audit that explicitly evaluates +3% before -2% within four hours, including fees/slippage and maximum adverse excursion, before making any trading or profitability claim.
5. Keep historical book/push limitations explicit; do not call shadow detections accepted alerts.

**Status:** replay/data integrity COMPLETE; Radar 8 detector discrimination NO-GO; profitability NOT TESTED; no production promotion; paper-only and real-order execution disabled.
