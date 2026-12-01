# Build224 prospective cohort: encryption setup

This setup is required before the retrospective full-universe cohort workflow can download or archive market data. The workflow intentionally stops before collection unless an AES-256-GCM key is present.

## 1. Generate a private 32-byte key

On the trusted device that will retain the decryption key (for example, Termux):

```sh
openssl rand -hex 32
```

This prints 64 hexadecimal characters (32 random bytes). Generate it once. Store it in a password manager or another private recovery location. Do not paste the key into ChatGPT, issues, pull requests, source files, shell history, or commit messages.

## 2. Add it as a GitHub Actions repository secret

Open the repository's Actions secrets page:

https://github.com/bdalrhmnalslyhy704-jpg/RadarX-AI/settings/secrets/actions

Choose **New repository secret** and use this exact name:

`RADARX_PROSPECTIVE_COHORT_ENCRYPTION_KEY_HEX`

Paste the 64-character hexadecimal value as the secret value and save it. Do not create a repository variable; it must be a Secret.

## 3. Re-run the stopped capture

The latest guarded attempt was stopped at the secret preflight before any Binance market-data requests:

https://github.com/bdalrhmnalslyhy704-jpg/RadarX-AI/actions/runs/46734207227

After saving the secret, use **Actions → Build 224 — Capture Locked Out-of-Time Backfill Cohort → Run workflow**. Select branch `research/build224-prospective-full-universe-20261201` and set `max_symbols=500`. This starts the current branch SHA; do not rerun an older failed SHA.

## Minimum observation horizon

The predeclared backfill starts at `2026-11-18T00:14:59.999Z`. The paired daily-bootstrap execution policy requires at least 20 distinct UTC-day blocks. On 2026-12-01 this cohort has only about 14 UTC dates available; the 20-day calendar horizon is not reached until 2026-12-08 UTC, after the final four-hour labels mature. Do not relax the 20-day requirement or use the cohort for training, selection, calibration, or scoring: it remains `LOCKED_UNSCORED` until a separate evaluation protocol is predeclared and approved.

## Security and data contract

- The capture uses the all-eligible currently trading Binance Spot/USDT universe (hard cap 500; it fails closed rather than silently truncating).
- Event eligibility is calculated from point-in-time historical 24-hour quote volume at each decision time; current 24-hour ticker volume is diagnostic only.
- The cohort begins strictly after the legacy dataset's last resolved four-hour label.
- All candidate-symbol coverage, decision-time row coverage, label maturity, raw archive checksums, and canonical dataset SHA are verified before encryption.
- Plaintext cohort and raw candle archives are removed before the workflow uploads the encrypted bundle. The workflow uploads no plaintext dataset artifact.
- The secret is needed later to decrypt the bundle. Keep it safe and do not rotate it until every retained bundle encrypted with it has been recovered or deliberately discarded.
- This cohort remains `LOCKED_UNSCORED`: collection does not authorize training, feature/threshold selection, model scoring, opening outer validation, opening the holdout, or trading.
