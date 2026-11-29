#!/usr/bin/env python3
"""Build224 CatBoost challenger; outer holdout is deliberately never read/scored."""
from __future__ import annotations
import argparse, hashlib, json, math, os, platform, sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import sklearn
from catboost import CatBoostClassifier
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import average_precision_score, brier_score_loss, log_loss, roc_auc_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

EXPECTED_SHA = "f9923205db04e0356b0df078c138b8862987b42bbf81b7e329d29179392f8a77"
EXPECTED_ROWS = 32300
DAY_MS = 86_400_000
COST_PCT = 0.30  # 30 bps round trip, expressed in percentage points
SEED = 22429

def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()

def load_rows(path: Path):
    # Use the exact Node contract implementation; Python JSON serialization
    # is not byte-compatible with JSON.stringify for every numeric edge case.
    raw = path.read_bytes()
    raw_digest = sha256(raw)
    try:
        payload = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RuntimeError("DATASET_JSON_INVALID") from exc
    if payload.get("schema") != "RADARX_BUILD224_BINANCE_SPOT_4H_FIRST_TOUCH_DATASET_V2":
        raise RuntimeError("DATASET_SCHEMA_MISMATCH")
    verifier = Path(__file__).with_name("verify_cohort.mjs")
    import subprocess
    try:
        checked = subprocess.run(
            ["node", str(verifier), str(path), EXPECTED_SHA],
            check=True, capture_output=True, text=True, timeout=180
        )
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or exc.stdout or str(exc)).strip()
        raise RuntimeError("CANONICAL_COHORT_VERIFICATION_FAILED:" + detail) from exc
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("CANONICAL_COHORT_VERIFICATION_TIMEOUT") from exc
    rows = payload["rows"]
    return rows, EXPECTED_SHA, raw_digest

def vector(row):
    seq = row.get("temporal_sequence")
    if not isinstance(seq, list) or len(seq) != 24:
        raise RuntimeError("TEMPORAL_SEQUENCE_SHAPE_INVALID:" + str(row.get("id")))
    out=[]
    for step in seq:
        if not isinstance(step, list) or len(step) != 29:
            raise RuntimeError("TEMPORAL_CHANNEL_WIDTH_INVALID:" + str(row.get("id")))
        for v in step:
            if v is None:
                out.append(np.nan)
            elif isinstance(v, (int,float)) and math.isfinite(float(v)):
                out.append(float(v))
            else:
                raise RuntimeError("TEMPORAL_FEATURE_INVALID:" + str(row.get("id")))
    return out

def split_outer(rows):
    days=sorted({(int(r["at"])//DAY_MS)*DAY_MS for r in rows})
    if len(days)<8: raise RuntimeError("INSUFFICIENT_UTC_DAYS")
    a=int(len(days)*.60); b=int(len(days)*.80)
    train_days=set(days[:a]); val_days=set(days[a+1:b]); hold_days=set(days[b+1:])
    purge=set(days[a:a+1]+days[b:b+1])
    train=[r for r in rows if (int(r["at"])//DAY_MS)*DAY_MS in train_days]
    val=[r for r in rows if (int(r["at"])//DAY_MS)*DAY_MS in val_days]
    # Do not materialize, inspect, or score holdout rows.
    if not train or not val or not hold_days or not purge: raise RuntimeError("EMPTY_PURGED_PARTITION")
    if max(int(r["at"]) for r in train) >= min(int(r["at"]) for r in val)-DAY_MS:
        raise RuntimeError("PURGE_BOUNDARY_FAILURE")
    return train,val,{"total_days":len(days),"train_days":len(train_days),
      "validation_days":len(val_days),"purged_days":len(purge),"holdout_days":len(hold_days)}

def inner_folds(rows, count=3):
    days=sorted({(int(r["at"])//DAY_MS)*DAY_MS for r in rows})
    # Three expanding-window folds, each separated from validation by one full UTC day.
    folds=[]
    n=len(days)
    for k in range(count):
        val_start=max(1, int(n*(0.55+0.12*k)))
        val_end=min(n, int(n*(0.70+0.12*k)))
        if val_start>=n or val_end<=val_start: continue
        train_days=set(days[:max(1,val_start-1)])
        val_days=set(days[val_start:val_end])
        tr=[r for r in rows if (int(r["at"])//DAY_MS)*DAY_MS in train_days]
        va=[r for r in rows if (int(r["at"])//DAY_MS)*DAY_MS in val_days]
        if len(tr)<100 or len(va)<50: continue
        if max(int(r["at"]) for r in tr)>=min(int(r["at"]) for r in va)-DAY_MS:
            raise RuntimeError("INNER_PURGE_BOUNDARY_FAILURE")
        folds.append((tr,va))
    if len(folds)!=3: raise RuntimeError(f"EXPECTED_THREE_INNER_FOLDS_GOT_{len(folds)}")
    return folds

def xy(rows):
    X=np.asarray([vector(r) for r in rows],dtype=np.float32)
    y=np.asarray([1 if r.get("outcome")=="UP" else 0 for r in rows],dtype=np.int8)
    if len(np.unique(y))!=2: raise RuntimeError("SINGLE_CLASS_PARTITION")
    return X,y

def metrics(y,p):
    p=np.clip(np.asarray(p,dtype=float),1e-7,1-1e-7)
    return {"brier":float(brier_score_loss(y,p)),
      "log_loss":float(log_loss(y,p,labels=[0,1])),
      "roc_auc":float(roc_auc_score(y,p)),
      "average_precision":float(average_precision_score(y,p))}

def fit_pair(train_rows, valid_rows):
    X,y=xy(train_rows); V,vy=xy(valid_rows)
    logistic=make_pipeline(SimpleImputer(strategy="median",add_indicator=True),
      StandardScaler(),LogisticRegression(C=0.1,max_iter=2000,random_state=SEED))
    logistic.fit(X,y); lp=logistic.predict_proba(V)[:,1]
    cb=CatBoostClassifier(iterations=500,depth=6,learning_rate=.035,
      loss_function="Logloss",eval_metric="Logloss",l2_leaf_reg=5,
      random_seed=SEED,verbose=False,allow_writing_files=False,
      thread_count=max(1,min(4,os.cpu_count() or 1)))
    # Fixed iteration budget: the scored validation fold is never used for early stopping.
    cb.fit(X,y,verbose=False)
    cp=cb.predict_proba(V)[:,1]
    return vy,lp,cp

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--input",required=True); ap.add_argument("--output",required=True)
    ap.add_argument("--source-sha",required=True)
    args=ap.parse_args()
    if len(args.source_sha)!=40: raise RuntimeError("SOURCE_COMMIT_SHA_INVALID")
    rows,digest,raw_digest=load_rows(Path(args.input))
    train,outer_val,partition=split_outer(rows)
    folds=inner_folds(train)
    fold_reports=[]; oof_y=[]; oof_cb=[]; oof_log=[]
    for i,(tr,va) in enumerate(folds,1):
        y,lp,cp=fit_pair(tr,va)
        fold_reports.append({"fold":i,"train_rows":len(tr),"validation_rows":len(va),
          "logistic":metrics(y,lp),"catboost":metrics(y,cp)})
        oof_y.extend(y.tolist()); oof_cb.extend(cp.tolist()); oof_log.extend(lp.tolist())
    # Outer validation is evaluated once after all model settings are fixed.
    y,lp,cp=fit_pair(train,outer_val)
    report={"schema":"RADARX_BUILD224_CATBOOST_LOGISTIC_INNER_ONLY_V1",
      "status":"METRICS_ONLY_NO_PROMOTION",
      "integrity":{"dataset_sha256":digest,"raw_file_sha256":raw_digest,"row_count":len(rows),
        "source_commit_sha":args.source_sha,"feature_schema":"24X29_ROW_MAJOR_696",
        "holdout_opened":False,"holdout_scored":False},
      "runtime":{"python":platform.python_version(),"numpy":np.__version__,
        "scikit_learn":sklearn.__version__},
      "partition":partition,
      "comparator_id":"SKLEARN_LOGISTIC_RESEARCH_REIMPLEMENTATION_NOT_YET_BITWISE_PARITY_WITH_PROJECT_TEMPORAL_LOGISTIC",
      "inner_fold_count":len(fold_reports),
      "inner_folds":fold_reports,
      "inner_oof":{"logistic":metrics(oof_y,oof_log),"catboost":metrics(oof_y,oof_cb)},
      "outer_validation_once":{"rows":len(outer_val),"logistic":metrics(y,lp),
        "catboost":metrics(y,cp)},
      "decision":{"catboost_predictive_candidate":
        all(f["catboost"]["brier"]<f["logistic"]["brier"] and
            f["catboost"]["log_loss"]<f["logistic"]["log_loss"] for f in fold_reports),
        "trading_profitability_proven":False,
        "paired_bootstrap_completed":False,
        "promotion_allowed":False},
      "notes":["No holdout rows or metrics were accessed.",
        "Logistic comparator is an independent sklearn refit on the same 696 features and fold rows; exact parity with the project temporal-logistic implementation is not yet established.",
        "This first implementation compares predictive metrics only.",
        "Trading PnL, win rate, drawdown and paired bootstrap remain mandatory before any claim of profitability."]}
    Path(args.output).parent.mkdir(parents=True,exist_ok=True)
    Path(args.output).write_text(json.dumps(report,indent=2)+"\n")
    print(json.dumps({"status":report["status"],"inner_folds":len(fold_reports),
      "outer_validation_rows":len(outer_val),"report":args.output}))
if __name__=="__main__": main()
