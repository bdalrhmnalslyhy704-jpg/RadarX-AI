#!/usr/bin/env node
import {readFile,mkdir,writeFile,rename} from 'node:fs/promises';
import {dirname,resolve,join} from 'node:path';

const EXPECTED_DATASET_SHA='c2e9f03b3627d5edfc304485090dbb009b74c57d83853409b3ae1ff3259f151b';
const DATASET_SOURCE_SHA='a697d3de1f0a4a08be3d1de6100d5f38ed0c5f34';
const STAGES=Object.freeze({
  BASE:['COGNITIVE_MLP_V5','MLP_GBDT_HYBRID','TCN_V8'],
  TCN_V9:['TCN_V9'],
  TCN_V10:['TCN_V10'],
  TCN_V11:['TCN_V11'],
  TCN_LSTM_INNER:['TCN_LSTM_HYBRID'],
  HYBRID_ATTENTION:['HYBRID_TCN_ATTENTION'],
  DENSE_MLP:['DENSE_MLP']
});
const finite=value=>value!==null&&value!==undefined&&value!==''&&
  typeof value!=='boolean'&&Number.isFinite(Number(value));
async function atomicJson(path,value){
  await mkdir(dirname(path),{recursive:true});
  const temporary=path+'.tmp-'+process.pid;
  await writeFile(temporary,JSON.stringify(value,null,2)+'\\n',{flag:'wx'});
  await rename(temporary,path);
}
async function main(){
  const inputDir=resolve(process.argv[2]||'artifacts/stages');
  const outputPath=resolve(process.argv[3]||'artifacts/staged-neural-summary.json');
  const expectedSourceSha=String(process.env.EXPECTED_MODEL_SOURCE_SHA||'').toLowerCase();
  if(!/^[a-f0-9]{40}$/.test(expectedSourceSha))
    throw new Error('EXPECTED_MODEL_SOURCE_SHA_REQUIRED');
  const failures=[];
  const stages={};
  const modelResults=[];
  let datasetRows=null;
  for(const [stage,expectedFamilies] of Object.entries(STAGES)){
    const reportPath=join(inputDir,`radarx-build224-neural-stage-${stage}-${expectedSourceSha}`,'benchmark.json');
    let report;
    try{report=JSON.parse(await readFile(reportPath,'utf8'));}
    catch(error){
      failures.push('STAGE_REPORT_MISSING_OR_INVALID:'+stage+':'+String(error?.message||error));
      continue;
    }
    const innerOnly=stage==='TCN_LSTM_INNER';
    const datasetSha=innerOnly?report.dataset_sha256:report.integrity?.dataset_sha256;
    const datasetSourceSha=innerOnly?report.dataset_source_commit_sha:report.integrity?.dataset_source_commit_sha;
    const sourceSha=innerOnly?report.code_commit_sha:report.integrity?.model_source_commit_sha;
    const rows=innerOnly?Number(report.dataset_row_count):Number(report.integrity?.row_count);
    if(sourceSha!==expectedSourceSha)failures.push('MODEL_SOURCE_SHA_MISMATCH:'+stage);
    if(datasetSourceSha!==DATASET_SOURCE_SHA)failures.push('DATASET_SOURCE_SHA_MISMATCH:'+stage);
    if(datasetSha!==EXPECTED_DATASET_SHA)failures.push('DATASET_SHA_MISMATCH:'+stage);
    if(!Number.isInteger(rows)||rows!==103864)failures.push('DATASET_ROW_COUNT_MISMATCH:'+stage);
    if(datasetRows===null)datasetRows=rows;
    else if(datasetRows!==rows)failures.push('CROSS_STAGE_DATASET_ROW_COUNT_MISMATCH:'+stage);
    const paperTrading=innerOnly?report.paper_trading:report.policy?.paper_trading;
    const realExecution=innerOnly?report.real_order_execution:report.policy?.real_order_execution;
    if(paperTrading!==true||realExecution!==false)failures.push('PAPER_ONLY_POLICY_INVALID:'+stage);
    const cost=innerOnly?report.round_trip_cost_bps:report.benchmark?.policy?.round_trip_cost_bps;
    if(Number(cost)!==30)failures.push('ROUND_TRIP_COST_NOT_30_BPS:'+stage);
    let holdout=null;
    if(innerOnly){
      holdout=report.holdout??null;
      if(holdout?.opened!==false||holdout?.metrics_read!==false)
        failures.push('TCN_LSTM_INNER_STAGE_HOLDOUT_NOT_LOCKED:'+stage);
    }else{
      holdout=report.benchmark?.holdout_access??null;
    }
    const rowsForStage=[];
    if(!innerOnly){
      for(const family of expectedFamilies){
        const item=(report.model_comparison||[]).find(row=>row.model===family)??null;
        if(!item){
          failures.push('EXPECTED_MODEL_RESULT_MISSING:'+stage+':'+family);
          continue;
        }
        const holdoutMetrics=report.benchmark?.models?.[family]?.holdout??{};
        const passed=item.acceptance==='PASS'&&
          finite(item.net_pnl_pct)&&Number(item.net_pnl_pct)>0&&
          finite(item.win_rate_pct)&&Number(item.win_rate_pct)>=90&&
          finite(item.max_drawdown_pct)&&Number(item.max_drawdown_pct)<=8&&
          finite(item.trades)&&Number(item.trades)>=100&&
          Number(cost)===30;
        const result={
          stage,model:family,status:item.status??null,
          validation_brier:item.validation_brier??null,
          raw_validation_brier:item.raw_validation_brier??null,
          calibrated_validation_brier:item.calibrated_validation_brier??null,
          holdout_brier:item.brier??null,
          logistic_holdout_brier:item.logistic_brier??null,
          trades:item.trades??null,
          win_rate_pct:item.win_rate_pct??null,
          net_pnl_pct:item.net_pnl_pct??null,
          max_drawdown_pct:item.max_drawdown_pct??null,
          acceptance:item.acceptance??'NOT_EVALUATED',
          acceptance_gates:item.acceptance_gates??null,
          holdout_evaluated:holdoutMetrics.evaluated===true,
          profitability_proven:passed
        };
        rowsForStage.push(result);
        modelResults.push(result);
      }
    }
    stages[stage]={
      report_status:report.status??null,
      rows,dataset_sha256:datasetSha,
      source_commit_sha:sourceSha,
      dataset_source_commit_sha:datasetSourceSha,
      expected_models:expectedFamilies,
      model_results:rowsForStage,
      tcn_lstm_inner_diagnostics:innerOnly?report.tcn_lstm_inner_diagnostics??null:null,
      holdout_status:innerOnly
        ?(holdout?.status??'UNKNOWN')
        :(holdout?.opened===true?'OPENED_AFTER_VALIDATION_GATES':'LOCKED'),
      holdout_opened:innerOnly?false:holdout?.opened??false,
      paper_trading:paperTrading,
      real_order_execution:realExecution,
      round_trip_cost_bps:Number(cost)
    };
  }
  const profitabilityProven=modelResults.some(row=>row.profitability_proven===true);
  const summary={
    schema:'RADARX_BUILD224_STAGED_NEURAL_CLOSURE_RESEARCH_SUMMARY_V1',
    status:failures.length?'STAGED_RESEARCH_INTEGRITY_FAILED':
      profitabilityProven?'PROFITABILITY_GATES_PASSED_ON_LOCKED_HOLDOUT':'STAGED_RESEARCH_COMPLETE_PROFITABILITY_NOT_PROVEN',
    source_commit_sha:expectedSourceSha,
    dataset:{
      sha256:EXPECTED_DATASET_SHA,
      source_commit_sha:DATASET_SOURCE_SHA,
      rows:datasetRows,
      symbols:203,
      scope:'ARCHIVED_RAW_SPOT_COHORT_RECONSTRUCTED_NOT_ALL_ELIGIBLE_UNIVERSE'
    },
    cost_model:{round_trip_cost_bps:30,applied_to_every_stage:true},
    policy:{market:'BINANCE_SPOT_ONLY',paper_trading:true,real_order_execution:false,production_touched:false},
    stages,
    model_results:modelResults,
    profitability_proven:profitabilityProven,
    profitability_definition:{
      matched_round_trip_cost_bps:30,
      minimum_trades:100,
      minimum_win_rate_pct:90,
      strictly_positive_net_pnl:true,
      maximum_drawdown_pct:8,
      require_passed_acceptance_gates:true
    },
    failures
  };
  await atomicJson(outputPath,summary);
  console.log(JSON.stringify({
    status:summary.status,output:outputPath,
    completed_stages:Object.keys(stages),expected_stages:Object.keys(STAGES),
    model_results:modelResults.length,profitability_proven:profitabilityProven,
    failures
  },null,2));
  if(failures.length)process.exitCode=1;
}
try{await main();}
catch(error){
  console.error(JSON.stringify({status:'STAGED_RESEARCH_MERGE_FAILED',message:String(error?.message||error)},null,2));
  process.exitCode=1;
}
