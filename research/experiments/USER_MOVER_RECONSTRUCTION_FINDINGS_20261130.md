# User-Supplied Mover Reconstruction Findings — 2026-11-30

## Run provenance

- Workflow run: [46485519233](https://github.com/bdalrhmnalslyhy704-jpg/RadarX-AI/actions/runs/46485519233)
- Source commit: `7f438b9c02444ea19777ad59e570407010935bb9`
- Scope: source-manifest validation and monthly-move forensic reconstruction completed; the downstream Radar 8 historical replay was cancelled when a newer strict-gate experiment commit was pushed.
- This file records only completed acquisition/forensics outputs. It does not report historical detector accuracy, trade performance, model training, or profitability.

## Source and acquisition coverage

- Original source: 40 screenshot rows.
- Normalized source: 27 unique crypto Spot USDT symbols (36 capture rows), 3 tokenized security rows kept separate, and 1 unresolved source text row.
- Candidate symbols requested: 27.
- Candidate symbols found: 27.
- Candidate symbols missing: none.
- Closed daily history: 27/27 candidate symbols complete.
- Research cases: 36 total, comprising 27 user-supplied candidate symbols and 9 matched controls.
- Binance REST requests: 1,314; rate-limit responses: 0.
- Daily-history errors: one non-source candidate, `ANTBUSDT`, lacked sufficient closed daily history. No source candidate failed its daily-history fetch.
- Screenshot-history matcher: 27/27 symbol histories complete; 33/36 crypto capture rows matched within configured tolerances; 3/36 had no confident match.
- Matching window: 60 days, from `2026-10-01T18:33:12.541Z` through `2026-11-30T18:33:12.541Z`, using completed 5-minute candles.
- The source screenshots contain no verified capture timestamp. A matched time is a hypothesis, not proof of the screenshot's time. Neither the match nor the screenshot values are event labels or training rows.

## Exploratory candidate/control feature summaries

These are grouped forensic summaries of the current rolling 30-day event cases, not point-in-time reconstructions of the original screenshots.

| Feature | Candidate group (27) | Control group (9) |
|---|---:|---:|
| Median 1h volume ratio | 2.605x | 1.936x |
| Median 1h trade-count ratio | 2.000x | 1.848x |
| 1h taker-buy share | 49.92% | 59.73% |
| Mean 1h close location | 0.621 | 0.554 |
| 1h range vs baseline | 1.658x | 1.550x |
| 1h phase return | 2.532% | 1.630% |
| Median 30m volume ratio | 4.336x | 2.323x |
| Median 30m trade-count ratio | 3.235x | 1.932x |
| 30m taker-buy share | 55.03% | 64.88% |
| Mean 30m close location | 0.576 | 0.609 |
| 30m range vs baseline | 1.680x | 2.035x |
| 30m phase return | 0.922% | 0.484% |

Candidate transition summary: volume ratio 4.494x, trade-count ratio 2.938x, taker-buy share 49.92%, mean close location 0.6205, and 1h return 2.5316%.

Control transition summary: volume ratio 1.166x, trade-count ratio 1.146x, taker-buy share 59.73%, mean close location 0.5541, and 1h return 1.6302%.

## Interpretation

1. The candidate cohort shows stronger volume/trade acceleration than the matched controls in these rolling event cases.
2. Taker-buy share is not higher in the candidate group. It is lower in the 1h and 30m summaries. Therefore, taker-buy share alone is not a justified discriminator from this sample.
3. Close-location and range measures are mixed by horizon; they should be tested jointly with participation acceleration and anti-chase structure rather than promoted as fixed thresholds from this report.
4. The groups are small and selected from a rolling 30-day forensic process. The result is exploratory and may include selection effects. It is not proof of predictive power or profitability.

## Evaluation boundaries retained

- The source screenshot list is a symbol list, not a timestamped label set.
- The 30-day event anchors are selected ex-post from completed candles and are used only for research alignment, never detector input.
- The screenshots are not fed directly into the TCN training tensor.
- SmartTrader's separate +3% before -2% within 4h label, fixed cohort, purged walk-forward folds, locked holdout, and Logistic comparison remain unchanged.
- The Radar 8 replay must separately report broad watch candidates, strict candle/micro-gate candidates, and delivered/accepted notifications. Historical order-book and push delivery are not reconstructed here.
- No production promotion, live orders, or changes to the 750,000 USDT actionable-entry minimum are authorized by this report.
