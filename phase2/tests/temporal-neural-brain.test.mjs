import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {buildCognitiveLearningProfile} from '../core/cognitive-brain.mjs';
import {
  TEMPORAL_TARGET_DEFINITION,
  TEMPORAL_MODEL_ARCHITECTURE,
  temporalBinaryTarget,
  TEMPORAL_SEQUENCE_STEPS,
  TEMPORAL_SEQUENCE_CHANNELS,
  TEMPORAL_LATENT_CHANNELS,
  TEMPORAL_TRAINABLE_PARAMETER_COUNT,
  TEMPORAL_BRIER_SUPERIORITY_MARGIN,
  TEMPORAL_PAIRED_PNL_POLICY,
  hasTemporalBrierSuperiority,
  evaluatePairedPnlBootstrap,
  buildTemporalNeuralProfile,
  predictTemporalProbability
} from '../core/temporal-neural-brain.mjs';

const FOUR_HOURS=4*60*60*1000;
const EIGHT_HOURS=8*60*60*1000;
const BASE_TIME=1_710_000_000_000;

function sequenceFor(up,index=0){
  return Array.from({length:TEMPORAL_SEQUENCE_STEPS},(_,step)=>{
    const pulse=Math.sin((step+index%7)*0.31)*0.04;
    return up
      ?[0.9+pulse,1.2,0.8,1.1,0.7,0.5,-0.2,0.9,1.25,1.1,0.8,0.7,0.4,0.5,0.7,0.2,1.1,0.9,1.2,1.4,0.6,0.3,0.8,1.4,0.9,0.1,1.2,1.0,1]
      :[-0.9-pulse,-1.1,-0.8,-1.0,-0.7,-0.5,0.2,-0.9,-1.0,-0.8,-0.9,-0.7,-0.4,0.5,-0.8,0.9,-0.7,-0.6,-1.1,-1.3,0.7,0.9,-0.8,-1.4,-0.9,0.1,-1.2,-1.0,1];
  });
}
function sample(group,index,{up=null}={}){
  const signal=up===null?(index%2===0):up;
  const at=BASE_TIME+group*EIGHT_HOURS;
  return {
    id:'TCN-'+group+'-'+index,
    symbol:'PAIR'+String(index).padStart(3,'0')+'USDT',
    at,resolved_at:at+FOUR_HOURS,horizon_ms:FOUR_HOURS,
    training_eligible:true,historical_baseline:true,closed_candle_baseline:false,
    target_definition:TEMPORAL_TARGET_DEFINITION,
    outcome_source:'HISTORICAL_CLOSED_CANDLE_FIRST_PASSAGE_V1',
    outcome:signal?'UP':'DOWN',return_pct:signal?2.4:-2.2,
    first_passage:{hit:signal?'TAKE_PROFIT_REACHED_FIRST':'STOP_LEVEL_REACHED_FIRST',
      outcome:signal?'UP':'DOWN',path_resolution:'15M'},
    temporal_sequence:sequenceFor(signal,group+index)
  };
}

test('temporal target encodes only an actual +3% first-passage as success',()=>{
  assert.equal(temporalBinaryTarget('UP'),1);
  assert.equal(temporalBinaryTarget('DOWN'),0);
  assert.equal(temporalBinaryTarget('FLAT'),0);
});

test('TCN baseline gates require a strict 0.003 Brier improvement',()=>{
  assert.equal(TEMPORAL_BRIER_SUPERIORITY_MARGIN,0.003);
  assert.equal(hasTemporalBrierSuperiority(0.4,0.4029),false,
    'a 0.0029 improvement must not pass the policy gate');
  assert.equal(hasTemporalBrierSuperiority(0.4,0.403),false,
    'an improvement equal to the required margin must not pass a strict gate');
  assert.equal(hasTemporalBrierSuperiority(0.4,0.4031),true,
    'an improvement greater than 0.003 must pass');
  assert.equal(hasTemporalBrierSuperiority(null,0.5),false,
    'missing metrics must fail closed');
});

function pairedPnlFixture({days=20,perDay=5,modelProbability=0.9,logisticProbability=0.1,grossReturnForDay=null}={}){
  const baseUtcDay=Math.floor(BASE_TIME/86_400_000);
  return Array.from({length:days*perDay},(_,index)=>{
    const day=Math.floor(index/perDay);
    const slot=index%perDay;
    const at=(baseUtcDay+day)*86_400_000+slot*60_000;
    return {
      id:'PAIRED-PNL-'+day+'-'+slot,
      symbol:'PAIR'+String(index).padStart(4,'0')+'USDT',
      at,exit_at:at+FOUR_HOURS,
      gross_return_pct:typeof grossReturnForDay==='function'
        ?Number(grossReturnForDay(day)):0.7+(day%5)*0.1,
      model_probability:modelProbability,
      logistic_probability:logisticProbability
    };
  });
}

test('paired PnL bootstrap beats Logistic only with a deterministic positive day-cluster confidence interval',()=>{
  assert.equal(TEMPORAL_PAIRED_PNL_POLICY.minimum_paired_samples,100);
  assert.equal(TEMPORAL_PAIRED_PNL_POLICY.minimum_utc_day_blocks,20);
  assert.equal(TEMPORAL_PAIRED_PNL_POLICY.minimum_model_trades,20);
  assert.equal(TEMPORAL_PAIRED_PNL_POLICY.round_trip_cost_pct,0.30);
  assert.equal(TEMPORAL_PAIRED_PNL_POLICY.probability_threshold,0.65);
  const observations=pairedPnlFixture();
  const first=evaluatePairedPnlBootstrap(observations,'test-seed-fixed');
  const second=evaluatePairedPnlBootstrap(observations,'test-seed-fixed');
  assert.deepEqual(first,second,'bootstrap output must be reproducible for the same frozen holdout');
  assert.equal(first.passed,true);
  assert.equal(first.reason,null);
  assert.equal(first.paired_sample_count,100);
  assert.equal(first.independent_utc_day_blocks,20);
  assert.equal(first.model_trade_count,60,
    'the 3-position and 4h-hold simulator can open only three same-day positions');
  assert.equal(first.logistic_trade_count,0);
  assert.ok(first.model_total_net_return_pct>first.logistic_total_net_return_pct);
  assert.ok(first.bootstrap_ci_95_lower_pct>0);
  assert.ok(first.one_sided_p_value<=0.05);
  assert.equal(first.resampling_unit,'UTC_DAY_CLUSTER');
});

test('paired PnL simulation ranks simultaneous entries by each model score under the three-position cap',()=>{
  const baseUtcDay=Math.floor(BASE_TIME/86_400_000);
  const modelScores=[0.95,0.90,0.85,0.40,0.30];
  const logisticScores=[0.10,0.20,0.70,0.85,0.95];
  const grossReturns=[1.0,1.0,1.0,-1.0,-1.0];
  const observations=Array.from({length:20*5},(_,index)=>{
    const day=Math.floor(index/5),slot=index%5;
    const at=(baseUtcDay+day)*86_400_000+12*60*60*1000;
    return {
      id:'SIMULTANEOUS-'+day+'-'+slot,
      symbol:'PAIR'+String(index).padStart(4,'0')+'USDT',
      at,exit_at:at+FOUR_HOURS,gross_return_pct:grossReturns[slot],
      model_probability:modelScores[slot],logistic_probability:logisticScores[slot]
    };
  });
  const result=evaluatePairedPnlBootstrap(observations,'simultaneous-ranked-entries');
  assert.equal(result.passed,true);
  assert.equal(result.paired_sample_count,100);
  assert.equal(result.independent_utc_day_blocks,20);
  assert.equal(result.model_trade_count,60);
  assert.equal(result.logistic_trade_count,60);
  assert.ok(result.model_total_net_return_pct>result.logistic_total_net_return_pct,
    'TCN and Logistic must each select their own highest-probability three opportunities');
  assert.ok(result.bootstrap_ci_95_lower_pct>0);
});

test('paired PnL bootstrap rejects positive aggregate PnL without statistically significant day-level superiority',()=>{
  const observations=pairedPnlFixture({
    grossReturnForDay:day=>day<16?0.6:-0.8
  });
  const result=evaluatePairedPnlBootstrap(observations,'positive-net-but-uncertain');
  assert.equal(result.paired_sample_count,100);
  assert.equal(result.independent_utc_day_blocks,20);
  assert.equal(result.model_trade_count,60,
    'the 3-position and 4h-hold simulator can open only three same-day positions');
  assert.ok(result.model_total_net_return_pct>0,
    'the test case must have positive net PnL after the fixed round-trip cost');
  assert.ok(result.model_total_net_return_pct>result.logistic_total_net_return_pct,
    'the test case must beat the zero-trade Logistic baseline in aggregate PnL');
  assert.ok(result.bootstrap_ci_95_lower_pct<=0,
    'high day-to-day variance must leave zero inside the confidence interval');
  assert.ok(result.one_sided_p_value>0.05);
  assert.equal(result.passed,false);
  assert.equal(result.reason,'PAIRED_BOOTSTRAP_95_PERCENT_CI_INCLUDES_ZERO');
});

test('paired PnL bootstrap rejects a holdout without 20 independent UTC-day blocks',()=>{
  const result=evaluatePairedPnlBootstrap(
    pairedPnlFixture({days:10,perDay:10}),'insufficient-day-blocks');
  assert.equal(result.passed,false);
  assert.equal(result.reason,'INSUFFICIENT_INDEPENDENT_UTC_DAY_BLOCKS');
  assert.equal(result.paired_sample_count,100);
  assert.equal(result.independent_utc_day_blocks,10);
  assert.equal(result.bootstrap_iterations,0);
});

test('paired PnL bootstrap rejects a model that never enters despite 100 paired opportunities',()=>{
  const result=evaluatePairedPnlBootstrap(
    pairedPnlFixture({modelProbability:0.4,logisticProbability:0.4}),'no-model-trades');
  assert.equal(result.passed,false);
  assert.equal(result.reason,'INSUFFICIENT_TCN_HOLDOUT_TRADES');
  assert.equal(result.paired_sample_count,100);
  assert.equal(result.model_trade_count,0);
  assert.equal(result.bootstrap_iterations,5000);
});

test('temporal network fails closed without first-passage tensor samples',()=>{
  const profile=buildTemporalNeuralProfile([]);
  assert.equal(profile.probability_ready,false);
  assert.equal(profile.live_eligibility_ready,false);
  assert.equal(profile.trained,false);
  assert.equal(predictTemporalProbability(sequenceFor(true),profile),null);
  assert.equal(profile.target_definition,TEMPORAL_TARGET_DEFINITION);
  assert.equal(profile.temporal_label_resolution,'15M_ONLY');
});

test('first-passage hit must agree with the UP, DOWN or FLAT label',()=>{
  const wrongUp={
    ...sample(0,0,{up:true}),
    first_passage:{hit:'STOP_LEVEL_REACHED_FIRST',outcome:'UP',path_resolution:'15M'}
  };
  const wrongDown={
    ...sample(0,1,{up:false}),
    first_passage:{hit:'TAKE_PROFIT_REACHED_FIRST',outcome:'DOWN',path_resolution:'15M'}
  };
  const wrongFlat={
    ...sample(0,2,{up:false}),
    outcome:'FLAT',return_pct:0,
    first_passage:{hit:'TAKE_PROFIT_REACHED_FIRST',outcome:'FLAT',path_resolution:'15M'}
  };
  const validFlat={
    ...sample(0,3,{up:false}),
    outcome:'FLAT',return_pct:0,
    first_passage:{hit:'NEITHER_LEVEL_REACHED_WITHIN_4H',outcome:'FLAT',path_resolution:'15M'}
  };
  const profile=buildTemporalNeuralProfile([wrongUp,wrongDown,wrongFlat,validFlat]);
  assert.equal(profile.resolved_samples,1,
    'contradictory barrier-hit metadata must not enter training, validation or holdout');
  assert.equal(profile.probability_ready,false);
});

test('conflicting duplicate first-passage labels invalidate the whole pair/candle independently of order',()=>{
  const up=sample(4,0,{up:true});
  const down={
    ...sample(4,0,{up:false}),
    id:'CONFLICTING-DOWN-LABEL',
    outcome:'DOWN',
    first_passage:{hit:'STOP_LEVEL_REACHED_FIRST',outcome:'DOWN',path_resolution:'15M'}
  };
  for(const rows of [[up,down],[down,up]]){
    const profile=buildTemporalNeuralProfile(rows);
    assert.equal(profile.resolved_samples,0,
      'input ordering must not decide which conflicting label is retained');
  }
});

test('failed outer validation leaves both TCN and tree holdouts sealed',()=>{
  const rows=[];
  for(let group=0;group<20;group++){
    for(let index=0;index<24;index++){
      const row=sample(group,index,{up:index<6});
      row.temporal_sequence=Array.from({length:TEMPORAL_SEQUENCE_STEPS},()=>{
        const step=Array(TEMPORAL_SEQUENCE_CHANNELS).fill(0);
        step[19]=1.35;
        return step;
      });
      rows.push(row);
    }
  }
  const profile=buildTemporalNeuralProfile(rows,{epochs:1});
  const regime=profile.regime_specialists.BTC_RISK_ON;
  assert.ok(profile.supported_regimes.includes('BTC_RISK_ON'));
  assert.equal(regime.validation_passed,false);
  assert.equal(regime.holdout_model.evaluated,false);
  assert.equal(regime.holdout_model.sample_count,0);
  assert.equal(regime.holdout_model.partition_sample_count,regime.holdout_samples);
  assert.equal(regime.holdout_logistic.evaluated,false);
  assert.equal(regime.holdout_logistic.sample_count,0);
  assert.equal(regime.holdout_logistic.partition_sample_count,regime.holdout_samples);
  assert.equal(profile.holdout.evaluated,false);
  assert.equal(profile.holdout.sample_count,0);
  assert.equal(profile.holdout.partition_sample_count,profile.holdout_samples);
  assert.equal(profile.holdout_comparison.sample_count,0);

  const tree=profile.temporal_boosted_tree.regime_specialists.BTC_RISK_ON;
  assert.equal(tree.validation_passed,false);
  assert.equal(tree.holdout.evaluated,false);
  assert.equal(tree.holdout.sample_count,0);
  assert.equal(tree.holdout.partition_sample_count,tree.holdout_samples);
  assert.equal(tree.holdout_logistic.evaluated,false);
  assert.equal(tree.holdout_logistic.sample_count,0);
  assert.equal(tree.holdout_logistic.partition_sample_count,tree.holdout_samples);
  assert.equal(profile.temporal_boosted_tree.holdout_comparison.sample_count,0);
  assert.equal(profile.temporal_boosted_tree.holdout_comparison.partition_sample_count,
    tree.holdout_samples,
    'tree holdout partition size must remain visible without scoring any holdout row');
});

test('temporal boosted trees compete on the same first-passage target with regime-local purged blocks',()=>{
  const rows=[];
  const groups=70,perGroup=20;
  const signalValues=[-2.0,-0.5,0.5,2.0];
  for(let group=0;group<groups;group++){
    for(let index=0;index<perGroup;index++){
      const signal=signalValues[index%signalValues.length];
      // U-shaped labels are deliberately non-monotonic: extreme values are
      // positive on both sides, middle values negative. A depth-2 tree can
      // express the two boundaries; one pooled linear Logistic cannot.
      const up=Math.abs(signal)>1;
      const at=BASE_TIME+group*EIGHT_HOURS;
      const sequence=Array.from({length:TEMPORAL_SEQUENCE_STEPS},()=>{
        const step=Array(TEMPORAL_SEQUENCE_CHANNELS).fill(0);
        step[0]=signal;
        step[19]=-0.5; // BTC risk-off: a single independent regime specialist.
        return step;
      });
      rows.push({
        id:'TEMPORAL-U-SHAPE-'+group+'-'+index,
        symbol:'USHAPEPAIR'+String(index).padStart(2,'0')+'USDT',
        at,resolved_at:at+FOUR_HOURS,horizon_ms:FOUR_HOURS,
        training_eligible:true,historical_baseline:true,closed_candle_baseline:false,
        target_definition:TEMPORAL_TARGET_DEFINITION,
        outcome_source:'HISTORICAL_CLOSED_CANDLE_FIRST_PASSAGE_V1',
        outcome:up?'UP':'DOWN',return_pct:up?3.2:-2.3,
        first_passage:{hit:up?'TAKE_PROFIT_REACHED_FIRST':'STOP_LEVEL_REACHED_FIRST',
          outcome:up?'UP':'DOWN',path_resolution:'15M'},
        temporal_sequence:sequence
      });
    }
  }
  const profile=buildTemporalNeuralProfile(rows,{
    epochs:2,minimumHoldoutSamples:150,liveHoldoutSamples:150
  });
  const tree=profile.temporal_boosted_tree;
  assert.ok(tree,'the first-passage challenger diagnostics must always be present');
  assert.equal(tree.model_kind,'TEMPORAL_FIRST_PASSAGE_RESIDUAL_GBDT_V1');
  assert.equal(tree.target_definition,TEMPORAL_TARGET_DEFINITION);
  assert.equal(tree.architecture,'TEMPORAL_POOLED_58_NEWTON_GBDT_DEPTH2_24_ROUNDS');
  assert.equal(tree.trained,true,JSON.stringify({
    status:tree.status,
    supported_regimes:tree.supported_regimes,
    specialist:tree.regime_specialists.BTC_RISK_OFF
      ?{
        status:tree.regime_specialists.BTC_RISK_OFF.status,
        support_gaps:tree.regime_specialists.BTC_RISK_OFF.support_gaps,
        training_samples:tree.regime_specialists.BTC_RISK_OFF.training_samples,
        tree_count:tree.regime_specialists.BTC_RISK_OFF.tree_count,
        selection_passed:tree.regime_specialists.BTC_RISK_OFF.selection_passed,
        selection_brier:tree.regime_specialists.BTC_RISK_OFF.selection_brier,
        logistic_brier:tree.regime_specialists.BTC_RISK_OFF.selection_logistic_brier
      }:null
  }));
  assert.ok(tree.regime_specialists.BTC_RISK_OFF.tree_count>0);
  const expert=tree.regime_specialists.BTC_RISK_OFF;
  assert.equal(expert.supported,true);
  assert.equal(expert.selection_passed,true);
  assert.equal(expert.validation_passed,true,JSON.stringify({
    status:expert.status,selection:expert.selection_brier,
    selection_logistic:expert.selection_logistic_brier,
    validation:expert.validation,validation_logistic:expert.validation_logistic
  }));
  assert.equal(expert.holdout_passed,true,JSON.stringify({
    status:expert.status,holdout:expert.holdout,holdout_logistic:expert.holdout_logistic
  }));
  assert.ok(expert.max_training_outcome_resolved_at<expert.training_cutoff_at);
  assert.ok(expert.training_cutoff_at<expert.member_selection_cutoff_at);
  assert.ok(expert.member_selection_cutoff_at<expert.calibration_cutoff_at);
  assert.ok(expert.calibration_cutoff_at<=expert.validation_start_at);
  assert.ok(expert.validation_start_at<profile.holdout_start_at);
  assert.ok(expert.holdout.sample_count>=150);
  assert.ok(expert.validation.model_brier_score+0.003<
    expert.validation_logistic.model_brier_score);
  assert.ok(expert.holdout.model_brier_score+0.003<
    expert.holdout_logistic.model_brier_score);
  assert.ok(expert.feature_importance.length>0);
  assert.ok(Math.abs(expert.feature_importance.reduce((sum,row)=>
    sum+row.gain_share_pct,0)-100)<0.1);
  assert.ok(tree.holdout_comparison.passed);
});

test('temporal network trains only on valid tensors and keeps chronological validation and holdout separate',()=>{
  const rows=[];
  for(let group=0;group<32;group++){
    for(let index=0;index<36;index++){
      const row=sample(group,index,{up:index<8});
      // Keep enough distinct rows in each chronological regime block for the
      // independent 30-row probability-calibration gate to be testable.
      // see both UP and DOWN outcomes within its own market regime.
      row.temporal_sequence=row.temporal_sequence.map(step=>{
        const copy=step.slice();
        copy[19]=group%2===0?1.35:-1.35;
        return copy;
      });
      rows.push(row);
    }
  }
  rows.push({...sample(0,999),id:'BAD-LEGACY',outcome_source:'HISTORICAL_CLOSED_CANDLE'});
  rows.push({...sample(0,998),id:'BAD-SEQUENCE',temporal_sequence:[[1,2]]});
  const profile=buildTemporalNeuralProfile(rows,{epochs:2,minimumHoldoutSamples:80});
  assert.equal(profile.resolved_samples,32*36);
  assert.equal(profile.trained,true,JSON.stringify({
    status:profile.status,
    training_samples:profile.training_samples,
    validation_samples:profile.validation_samples,
    holdout_samples:profile.holdout_samples,
    shared_model_training_cutoff_at:profile.shared_model_training_cutoff_at,
    shared_model_member_selection_cutoff_at:profile.shared_model_member_selection_cutoff_at,
    shared_model_selection_cutoff_at:profile.shared_model_selection_cutoff_at,
    supported_regimes:profile.supported_regimes,
    regime_specialists:profile.regime_specialists
  }));
  assert.equal(profile.architecture,TEMPORAL_MODEL_ARCHITECTURE);
  assert.equal(profile.ensemble_members,3);
  assert.equal(profile.training_strategy,'SHARED_POOLED_TCN_TRAIN_ONLY_SELECTION_CALIBRATION_V1');
  assert.equal(profile.training_objective,'DIVERSE_PROPER_SCORING_RULE_TCN_ENSEMBLE_WITH_TRAIN_ONLY_CLASS_BALANCE_V1');
  assert.equal(profile.model_scope,'SHARED_POOLED_TCN_WITH_PER_REGIME_OUTER_GATES_AND_POOLED_LOGISTIC_ANCHOR');
  assert.equal(profile.member_selection_method,'SHARED_POOLED_CHRONOLOGICAL_MEMBER_AND_RESIDUAL_SCALE_SELECTION_BRIER');
  assert.equal(profile.regime_model_training_samples,profile.training_samples);
  assert.equal(profile.baseline_anchor,'SHARED_POOLED_TRAINING_ONLY_LOGISTIC_FROZEN');
  assert.equal(profile.residual_scale_selection,'SHARED_POOLED_SELECTION_BLOCK_BRIER_GRID_V1');
  assert.equal(profile.training_objective,'DIVERSE_PROPER_SCORING_RULE_TCN_ENSEMBLE_WITH_TRAIN_ONLY_CLASS_BALANCE_V1');
  assert.deepEqual(profile.candidate_residual_scales,[0,0.1,0.25,0.5,1]);
  assert.equal(profile.member_training_profiles.length,3);
  assert.equal(profile.member_training_profiles[0].trainingObjective,'UNWEIGHTED_BRIER_PROPER_SCORING_RULE');
  assert.equal(profile.member_training_profiles[1].trainingObjective,'UNWEIGHTED_LOG_LOSS_PROPER_SCORING_RULE');
  assert.equal(profile.member_training_profiles[2].trainingObjective,'MIXED_BRIER_LOG_LOSS_50_50_PROPER_SCORING_RULE');
  assert.equal(profile.member_training_profiles[2].positiveClassWeighting,'SQRT_INVERSE_PREVALENCE');
  assert.ok(profile.member_training_profiles.every(row=>
    Number.isFinite(Number(row.latentChannels))&&Number.isFinite(Number(row.trainableParameters))),
    'all members retain the fixed causal TCN architecture contract');
  assert.equal(new Set(profile.member_training_profiles.map(row=>JSON.stringify(row))).size,3,
    'ensemble members must use distinct deterministic training schedules');
  assert.equal(profile.sequence_steps,24);
  assert.equal(profile.sequence_channels,29);
  assert.equal(profile.latent_channels,TEMPORAL_LATENT_CHANNELS);
  assert.equal(profile.trainable_parameter_count,TEMPORAL_TRAINABLE_PARAMETER_COUNT);
  assert.equal(TEMPORAL_LATENT_CHANNELS,8);
  assert.equal(TEMPORAL_TRAINABLE_PARAMETER_COUNT,512,
    'the learned 29-to-8 projection must reduce the TCN residual to 512 parameters');
  assert.ok(profile.member_training_profiles.every(row=>
    row.latentChannels===8&&row.trainableParameters===512));
  assert.ok(profile.training_samples>=160);
  assert.equal(profile.training_samples,profile.shared_model_training_samples);
  assert.ok(profile.shared_model_selection_samples>=10);
  assert.ok(profile.shared_model_calibration_samples>=30);
  assert.ok(profile.shared_model_training_cutoff_at<profile.shared_model_member_selection_cutoff_at);
  assert.ok(profile.shared_model_member_selection_cutoff_at<profile.shared_model_selection_cutoff_at);
  assert.ok(profile.shared_model_selection_cutoff_at<=profile.outer_validation_start_at);
  assert.ok(profile.outer_validation_start_at<profile.outer_holdout_start_at);
  assert.ok(profile.max_training_outcome_resolved_at<profile.shared_model_training_cutoff_at);
  assert.ok(profile.validation_samples>=50);
  assert.ok(profile.holdout_samples>=40,
    'small research fixtures use the 40-sample research minimum; live readiness still requires 100');
  assert.equal(profile.training_positive_count+profile.training_negative_count,profile.training_samples);
  assert.equal(profile.regime_model_training_samples,profile.training_samples);
  assert.equal(profile.model_split_scope,'SHARED_POOLED_CHRONOLOGICAL_PURGED_WALK_FORWARD_WITH_REGIME_GATES_V1');
  for(const regime of profile.supported_regimes){
    const specialist=profile.regime_specialists[regime];
    assert.ok(specialist.max_training_outcome_resolved_at<specialist.training_cutoff_at);
    assert.ok(specialist.training_cutoff_at<specialist.member_selection_cutoff_at);
    assert.ok(specialist.member_selection_cutoff_at<specialist.calibration_cutoff_at);
    assert.ok(specialist.calibration_cutoff_at<=specialist.validation_start_at);
  }
  assert.ok(profile.validation.positive_rate_pct>=0&&profile.validation.positive_rate_pct<=100);
  assert.ok(profile.holdout.positive_rate_pct>=0&&profile.holdout.positive_rate_pct<=100);
  assert.ok(profile.max_training_outcome_resolved_at<profile.validation_start_at);
  assert.ok(profile.validation_start_at<profile.holdout_start_at);
  assert.equal(profile.holdout_comparison.sample_count,profile.holdout.sample_count,
    'the model comparison must report the exact number of holdout rows it actually scored');
  assert.ok(profile.holdout.partition_sample_count>=40,
    'the untouched holdout partition must retain its full population count for diagnostics');
  if(profile.holdout.evaluated!==true)
    assert.equal(profile.holdout.sample_count,0,
      'a sealed holdout must report zero scored rows, not pretend to have been evaluated');
  assert.ok(profile.holdout_comparison.sample_count===profile.holdout.sample_count,
    'the comparison count must equal the number of rows actually scored');
  assert.equal(profile.live_eligibility_ready,false,
    'a small research holdout must never satisfy the 100-outcome live gate');
  if(profile.probability_ready){
    const probability=predictTemporalProbability(sequenceFor(true),profile);
    assert.ok(Number.isFinite(probability)&&probability>=0&&probability<=1);
  }else{
    assert.equal(predictTemporalProbability(sequenceFor(true),profile),null,
      'no temporal probability is published until validation and untouched holdout pass');
  }
});

test('one shared TCN passes independent outer gates in each supported BTC regime',()=>{
  const rows=[];
  // Both classes have identical 24-step channel means and identical recent
  // 8-step summaries; only temporal order differs. The pooled Logistic anchor
  // cannot distinguish them, but the causal TCN can learn which pulse occurs first.
  for(let group=0;group<70;group++){
    for(let index=0;index<20;index++){
      const channelZeroFirst=index%2===0;
      const sequence=Array.from({length:TEMPORAL_SEQUENCE_STEPS},()=>{
        const step=Array(TEMPORAL_SEQUENCE_CHANNELS).fill(0);
        step[19]=1.35;
        return step;
      });
      for(let time=8;time<12;time++)
        sequence[time][channelZeroFirst?0:1]=1.2;
      for(let time=12;time<16;time++)
        sequence[time][channelZeroFirst?1:0]=1.2;
      const row=sample(group,index,{up:channelZeroFirst});
      row.temporal_sequence=sequence;
      rows.push(row);
    }
  }
  const profile=buildTemporalNeuralProfile(rows,{epochs:32});
  assert.equal(profile.trained,true);
  assert.equal(profile.regime_split_method,'SHARED_GLOBAL_TIME_SPLIT_WITH_REGIME_LOCAL_AUXILIARY_TREE_SPLITS_V1');
  assert.equal(profile.validation.evaluated,true);
  assert.equal(profile.shared_model_selection_passed,true,
    'the TCN must clear the internal selection gate on a non-linearly separable XOR target');
  assert.ok(profile.validation.pooled_logistic_brier_score-
    profile.validation.model_brier_score>0.003,
    'outer TCN must beat its fixed Logistic comparator by the unchanged 0.003 margin');
  assert.equal(profile.holdout.evaluated,true,JSON.stringify({
    shared_selection_passed:profile.shared_model_selection_passed,
    selected:profile.selected,
    selected_regimes:profile.selected_regimes,
    validation:profile.validation,
    holdout:profile.holdout,
    regime:profile.regime_specialists.BTC_RISK_ON
      ?{
        validation_passed:profile.regime_specialists.BTC_RISK_ON.validation_passed,
        validation_brier:profile.regime_specialists.BTC_RISK_ON.validation_brier,
        validation_logistic_brier:profile.regime_specialists.BTC_RISK_ON.validation_pooled_logistic_brier,
        selected_residual_scale:profile.regime_specialists.BTC_RISK_ON.selected_residual_scale,
        selection_qualified_candidates:profile.regime_specialists.BTC_RISK_ON.member_selection_qualified_candidates,
        selection_calibrator:profile.regime_specialists.BTC_RISK_ON.probability_calibration
      }:null
  }));
  assert.deepEqual(profile.supported_regimes,['BTC_RISK_ON']);
  const expert=profile.regime_specialists.BTC_RISK_ON;
  assert.equal(expert.model_scope,'SHARED_POOLED_TCN_WITH_PER_REGIME_OUTER_GATES');
  assert.equal(profile.training_strategy,'SHARED_POOLED_TCN_TRAIN_ONLY_SELECTION_CALIBRATION_V1');
  assert.equal(profile.training_objective,'DIVERSE_PROPER_SCORING_RULE_TCN_ENSEMBLE_WITH_TRAIN_ONLY_CLASS_BALANCE_V1');
  assert.equal(profile.model_scope,'SHARED_POOLED_TCN_WITH_PER_REGIME_OUTER_GATES_AND_POOLED_LOGISTIC_ANCHOR');
  assert.equal(profile.member_training_profiles_by_regime.BTC_RISK_ON.length,3);
  assert.equal(profile.member_training_profiles_by_regime.BTC_RISK_ON[2].positiveClassWeighting,'SQRT_INVERSE_PREVALENCE');
  const regimeMembers=profile.member_training_profiles_by_regime.BTC_RISK_ON;
  assert.equal(regimeMembers[0].trainingObjective,'UNWEIGHTED_BRIER_PROPER_SCORING_RULE');
  assert.equal(regimeMembers[1].trainingObjective,'UNWEIGHTED_LOG_LOSS_PROPER_SCORING_RULE');
  assert.equal(regimeMembers[2].trainingObjective,'MIXED_BRIER_LOG_LOSS_50_50_PROPER_SCORING_RULE');
  assert.equal(regimeMembers[2].positiveClassWeighting,'SQRT_INVERSE_PREVALENCE');
  assert.equal(expert.baseline_anchor_source,'SHARED_POOLED_TRAINING_ONLY');
  assert.equal(expert.baseline_anchor_training_samples,expert.shared_training_samples);
  assert.ok(expert.shared_training_samples>=160);
  assert.ok(expert.training_samples>=80);
  assert.equal(expert.training_samples,expert.regime_training_samples);
  assert.ok(expert.selection_samples>=10);
  assert.ok(expert.validation_samples>=24);
  assert.ok(expert.holdout_samples>=20);
  assert.ok(expert.max_training_outcome_resolved_at<expert.selection_start_at,
    'training labels must resolve before member selection begins');
  assert.equal(expert.probability_calibration.method,'CALIBRATION_BLOCK_SHRUNK_BRIER_PLATT_V2');
  assert.equal(expert.probability_calibration.fit_on,'SHARED_POOLED_CALIBRATION_BLOCK_TCN');
  assert.equal(expert.member_selection_source,'SHARED_POOLED_MEMBER_SELECTION_BLOCK');
  assert.equal(expert.calibration_source,'SHARED_POOLED_CALIBRATION_BLOCK');
  assert.equal(expert.neural_residual_contributes,expert.selected_residual_scale>0);
  assert.equal(expert.logistic_probability_calibration.fitted,true);
  assert.equal(expert.logistic_probability_calibration.sample_count,expert.selection_calibration_samples);
  assert.equal(expert.probability_calibration.sample_count,expert.selection_calibration_samples,
    'probability calibration may use only the disjoint later calibration block');
  assert.ok(expert.member_selection_samples>0);
  assert.ok(expert.selection_calibration_samples>0);
  assert.notEqual(expert.member_selection_samples,expert.selection_calibration_samples,
    'member ranking and probability calibration must not reuse the same rows');
  assert.equal(expert.probability_calibration.fit_on,'SHARED_POOLED_CALIBRATION_BLOCK_TCN');
  assert.equal(expert.logistic_probability_calibration.fitted,true);
  assert.equal(expert.logistic_probability_calibration.sample_count,expert.selection_calibration_samples,
    'the logistic challenger must be calibrated on the exact same regime-local later block');
  assert.ok(Number.isFinite(profile.validation.pooled_logistic_brier_score));
  assert.ok(Number.isFinite(profile.holdout.pooled_logistic_brier_score));
  assert.equal(profile.calibration_fit_scope,'SHARED_POOLED_CALIBRATION_BLOCK_ONLY');
  assert.equal(profile.training_strategy,'SHARED_POOLED_TCN_TRAIN_ONLY_SELECTION_CALIBRATION_V1');
  assert.equal(profile.training_objective,'DIVERSE_PROPER_SCORING_RULE_TCN_ENSEMBLE_WITH_TRAIN_ONLY_CLASS_BALANCE_V1');
  assert.equal(profile.model_scope,'SHARED_POOLED_TCN_WITH_PER_REGIME_OUTER_GATES_AND_POOLED_LOGISTIC_ANCHOR');
  assert.equal(typeof expert.member_selection_logistic_brier,'number');
  assert.ok(expert.member_selection_scores.every(row=>
    typeof row.beats_same_window_logistic==='boolean'));
  assert.ok(expert.selection_start_at<expert.calibration_start_at&&
    expert.calibration_start_at<expert.validation_start_at,
    'member selection, calibration and reported validation must use three disjoint chronological blocks');
  assert.ok(expert.validation_start_at<profile.holdout_start_at,
    'final holdout must remain strictly later than all fitting and selection data');
  assert.equal(profile.regime_specialists.BTC_RISK_OFF.status,'WAITING_FOR_REGIME_SPECIALIST_SAMPLE_COVERAGE');
  assert.ok(profile.regime_specialists.BTC_RISK_OFF.support_gaps.includes('HOLDOUT_SAMPLE_COUNT'));
  assert.ok(profile.holdout_comparison.sample_count>=40);
  assert.equal(profile.holdout_comparison.sample_count,profile.holdout.sample_count,
    'comparison sample count must describe rows actually evaluated');
  for(const regime of profile.supported_regimes){
    const specialist=profile.regime_specialists[regime];
    assert.ok(specialist.logistic_calibration_samples>=0);
    assert.equal(specialist.neural_residual_contributes,
      specialist.selected_residual_scale>0,
      'zero residual scale is not a neural-network contribution');
    if(!specialist.neural_residual_contributes){
      assert.equal(specialist.selected,false);
      assert.equal(specialist.probability_ready,false);
    }
  }
});

test('mature history reserves a broad untouched holdout and a wider regime-supported validation block',()=>{
  // 90×20 preserves the 60% regime-local training floor after reserving
  // the unchanged 25% untouched holdout and 300-row validation blocks.
  const rows=[];
  for(let group=0;group<90;group++){
    for(let index=0;index<20;index++){
      const row=sample(group,index);
      const btcRiskOn=group%2===0;
      row.temporal_sequence=row.temporal_sequence.map(step=>{
        const copy=step.slice();
        copy[19]=btcRiskOn?1.35:-1.35;
        return copy;
      });
      rows.push(row);
    }
  }
  const profile=buildTemporalNeuralProfile(rows,{epochs:2});
  assert.equal(profile.trained,true);
  assert.ok(profile.holdout_samples>=Math.max(300,Math.ceil(rows.length*0.25)),
    'mature history must retain at least twice the live holdout floor and 25% untouched samples');
  assert.ok(profile.regime_model_training_samples>=600,
    'the bounded holdout must leave a larger purged chronological block for temporal fitting');
  assert.deepEqual(profile.shared_model_split_fractions,
    {training:0.60,memberSelection:0.76,calibration:0.995},
    'mature histories must retain distinct member selection and broaden regime-local calibration without moving outer validation or holdout');
  assert.ok(profile.validation_samples>=300,
    'mature histories must reserve at least 300 observations for inner TCN validation');
  assert.deepEqual(profile.supported_regimes,['BTC_RISK_ON','BTC_RISK_OFF']);
  for(const regime of ['BTC_RISK_ON','BTC_RISK_OFF']){
    const expert=profile.regime_specialists[regime];
    assert.ok(expert.holdout_samples>=20);
    assert.ok([0,0.1,0.25,0.5,1].includes(expert.selected_residual_scale));
    assert.ok(expert.holdout_positive_samples>=5);
    assert.ok(expert.holdout_negative_samples>=20);
    assert.ok(expert.validation_start_at<profile.holdout_start_at);
  }
});

test('shared TCN learns pooled selection/calibration but keeps the outer regime gate local',()=>{
  const rows=[];
  for(let group=0;group<32;group++){
    let riskOn=true;
    if(group===15||group===16||group===18||group===20||group===23||group===25||group===27||group===31)riskOn=false;
    for(let index=0;index<12;index++){
      let up;
      if(group>=12&&group<=17&&riskOn)up=false;
      else if(group===15||group===16)up=index<3;
      else if(group===18)up=index<4;
      else if(group>=28&&group<=30)up=index<5;
      else if(riskOn&&[8,9,10,11,17,19,21,22,23,24,25,26,27].includes(group))up=false; // remove positive labels from the actual local selection window
      else if(group>=17&&group<=27)up=index<2;
      else up=index<2;
      const row=sample(group,index,{up});
      row.temporal_sequence=row.temporal_sequence.map(step=>{
        const copy=step.slice();
        copy[19]=riskOn?1.35:-1.35;
        return copy;
      });
      rows.push(row);
    }
  }
  const profile=buildTemporalNeuralProfile(rows,{epochs:2,minTrainingSamples:120});
  const expert=profile.regime_specialists.BTC_RISK_ON;
  assert.ok(expert.shared_training_samples>=120);
  assert.ok(expert.training_samples>=80);
  assert.equal(expert.training_samples,expert.regime_training_samples);
  assert.ok(expert.local_selection_samples>=30&&expert.local_selection_samples<expert.member_selection_samples,
    'only the local outer regime is counted separately from the pooled member-selection block');
  assert.equal(expert.local_selection_positive_samples,0);
  assert.equal(expert.member_selection_source,'SHARED_POOLED_MEMBER_SELECTION_BLOCK');
  assert.ok(expert.member_selection_samples>expert.local_selection_samples);
  assert.ok(expert.pooled_selection_diagnostic_positive_samples>0);
  assert.ok(expert.local_calibration_samples>=30,
    'local-regime calibration coverage remains visible while pooled calibrator can use both regimes');
  assert.equal(expert.calibration_source,'SHARED_POOLED_CALIBRATION_BLOCK');
  assert.ok(expert.calibration_samples>expert.local_calibration_samples);
  assert.ok(expert.pooled_calibration_diagnostic_positive_samples>0);
  assert.ok(expert.support_gaps.includes('VALIDATION_POSITIVE_CLASS'),
    'the specialist remains unavailable because its own later validation block lacks positive outcomes');
  assert.equal(expert.selected,false);
  assert.equal(expert.probability_ready,false);
  assert.equal(expert.probability_calibration?.fitted,true);
  assert.equal(expert.selected,false);
  assert.equal(expert.probability_ready,false,
    'a regime with unsupported validation outcomes must not publish a temporal probability');
  assert.equal(profile.live_eligibility_ready,false);
});

test('TCN fits, selects and calibrates each specialist only on its own BTC regime',()=>{
  const rows=[];
  // 100 chronological groups preserve separate regime-local fitting,
  // member-selection and larger calibration blocks before outer validation
  // and the untouched final holdout.
  for(let group=0;group<100;group++){
    const riskOn=group%2===0;
    for(let index=0;index<7;index++){
      let up;
      if(group>=85)up=index===0;          // untouched holdout: one positive per group
      else if(group>=61)up=index<2;       // outer validation: two positives per group
      else if(group>=48)up=index<2;       // local calibration: >=35 matured rows per regime
      else if(group>=33)up=index%2===0;  // local member-selection block
      else up=index<2;                    // independent training for both regimes
      const row=sample(group,index,{up});
      row.temporal_sequence=row.temporal_sequence.map(step=>{
        const copy=step.slice();
        copy[19]=riskOn?1.35:-1.35;
        return copy;
      });
      rows.push(row);
    }
  }
  const profile=buildTemporalNeuralProfile(rows,{epochs:2,minimumHoldoutSamples:80});
  assert.equal(profile.trained,true);
  assert.deepEqual(profile.supported_regimes,['BTC_RISK_ON','BTC_RISK_OFF']);
  for(const regime of ['BTC_RISK_ON','BTC_RISK_OFF']){
    const expert=profile.regime_specialists[regime];
    assert.equal(expert.member_selection_source,'SHARED_POOLED_MEMBER_SELECTION_BLOCK');
    assert.ok(expert.shared_calibration_samples>=30,
      'each BTC regime needs at least 30 matured calibration rows of its own');
    assert.equal(expert.calibration_source,'SHARED_POOLED_CALIBRATION_BLOCK');
    assert.ok(expert.calibration_samples>expert.local_calibration_samples);
  assert.ok(expert.pooled_calibration_diagnostic_positive_samples>0);
    assert.ok(expert.calibration_targets.positive>=5);
    assert.ok(expert.calibration_targets.negative>=20);
    assert.equal(expert.probability_calibration.fit_on,'SHARED_POOLED_CALIBRATION_BLOCK_TCN');
    assert.equal(expert.probability_calibration.fitted,true);
    assert.equal(expert.logistic_probability_calibration.fitted,true);
    assert.ok(expert.max_training_outcome_resolved_at<expert.selection_start_at);
    assert.ok(expert.selection_start_at<expert.calibration_start_at);
    assert.ok(expert.calibration_start_at<expert.validation_start_at);
    assert.ok(expert.validation_start_at<profile.holdout_start_at);
  }
  assert.equal(profile.live_eligibility_ready,false,
    'a research fixture must not satisfy the 150-outcome live holdout requirement');
});

test('thin BTC regime uses shared TCN weights but cannot publish a logistic-only substitute',()=>{
  const rows=[];
  for(let group=0;group<80;group++){
    const riskOn=group%2===0;
    for(let index=0;index<20;index++){
      const up=riskOn?group>=56&&index<6:index%4===0;
      const row=sample(group,index,{up});
      row.temporal_sequence=row.temporal_sequence.map(step=>{
        const copy=step.slice();copy[19]=riskOn?1.35:-1.35;return copy;
      });
      rows.push(row);
    }
  }
  const profile=buildTemporalNeuralProfile(rows,{epochs:1});
  const on=profile.regime_specialists.BTC_RISK_ON;
  const off=profile.regime_specialists.BTC_RISK_OFF;
  assert.equal(on.baseline_anchor_source,'SHARED_POOLED_TRAINING_ONLY');
  assert.equal(on.baseline_anchor_local_positive_samples,0);
  assert.equal(on.baseline_anchor_training_samples,profile.training_samples);
  assert.equal(on.training_positive_samples,0);
  assert.ok(profile.shared_model_training_targets.positive>0);
  assert.equal(on.baseline_anchor_source,'SHARED_POOLED_TRAINING_ONLY');
  assert.equal(on.neural_residual_contributes,on.selected_residual_scale>0);
  if(!on.neural_residual_contributes){assert.equal(on.selected,false);assert.equal(on.probability_ready,false);}
  assert.equal(off.baseline_anchor_source,'SHARED_POOLED_TRAINING_ONLY');
  assert.equal(profile.live_eligibility_ready,false,
    'live readiness still requires every supported regime to pass its untouched holdout');
});

test('V5, GBDT, hybrid and TCN consume identical first-passage rows and outer holdout',()=>{
  const rows=[];
  const groups=32,perGroup=36;
  for(let group=0;group<groups;group++){
    const riskOn=group%2===0;
    for(let index=0;index<perGroup;index++){
      const up=index%4===0;
      const row=sample(group,index,{up});
      row.temporal_sequence=row.temporal_sequence.map(step=>{
        const copy=step.slice();
        copy[19]=riskOn?1.35:-1.35;
        return copy;
      });
      row.features={
        volume_ratio:up?2.1:0.8,trade_ratio:up?1.7:0.85,
        taker_buy_ratio:up?0.62:0.44,close_location:up?0.82:0.32,
        higher_low:up,breakout_above_prior_high:false,
        compression_ratio:up?0.68:1.15,relative_strength_vs_btc_pct:up?1.1:-0.7,
        recent_15m_return_pct:up?0.45:-0.55,trend_aligned:up,
        micro_5m_available:true,micro_5m_taker_buy_ratio:up?0.61:0.43
      };
      rows.push(row);
    }
  }
  const profile=buildCognitiveLearningProfile(rows,{
    temporalSamples:rows,
    temporalOptions:{epochs:1},
    allowedOutcomeSources:['HISTORICAL_CLOSED_CANDLE_FIRST_PASSAGE_V1'],
    iterations:30,neuralIterations:30
  });
  const temporal=profile.temporal_network;
  const contract=profile.comparison_contract;
  assert.equal(contract.target_definition,TEMPORAL_TARGET_DEFINITION);
  assert.equal(contract.sample_identity_matches,true);
  assert.equal(contract.shared_outer_split_applied,true);
  assert.equal(contract.sample_fingerprint,contract.temporal_sample_fingerprint);
  assert.equal(contract.validation_start_at,temporal.outer_validation_start_at);
  assert.equal(contract.holdout_start_at,temporal.outer_holdout_start_at);
  assert.equal(contract.validation_sample_count_matches,true);
  assert.equal(contract.holdout_sample_count_matches,true);
  assert.equal(contract.validation_samples,contract.temporal_validation_samples);
  assert.equal(contract.holdout_samples,contract.temporal_holdout_samples);
  assert.equal(profile.neural_network.target_definition,TEMPORAL_TARGET_DEFINITION);
  assert.equal(temporal.target_definition,TEMPORAL_TARGET_DEFINITION);
  assert.equal(profile.neural_network.holdout.sample_count,contract.holdout_samples);
  assert.equal(contract.holdout_samples,temporal.outer_holdout_samples);
});

test('cognitive challenger refuses shared-split claims when its rows differ from TCN',()=>{
  const row={
    ...sample(0,0),
    features:{volume_ratio:1.8,trade_ratio:1.4,taker_buy_ratio:0.58,close_location:0.7},
  };
  const profile=buildCognitiveLearningProfile([row],{
    temporalSamples:[],
    allowedOutcomeSources:['HISTORICAL_CLOSED_CANDLE_FIRST_PASSAGE_V1']
  });
  assert.equal(profile.comparison_contract.sample_identity_matches,false);
  assert.equal(profile.comparison_contract.shared_outer_split_applied,false);
  assert.equal(profile.comparison_contract.shared_outer_split_applied,false);
  assert.equal(profile.comparison_contract.validation_sample_count_matches,false);
  assert.equal(profile.comparison_contract.holdout_sample_count_matches,false);
});

test('temporal network rejects wrong horizon, wrong target definition and incomplete sequences',()=>{
  const valid=sample(0,0);
  const wrongHorizon={...sample(1,0),horizon_ms:FOUR_HOURS/2};
  const wrongTarget={...sample(2,0),target_definition:'FOUR_HOUR_CLOSE_RETURN_V0'};
  const invalidSource={...sample(3,0),outcome_source:'LIVE_TICKER_PRICE'};
  const invalidTensor={...sample(4,0),temporal_sequence:Array.from({length:24},()=>Array(7).fill(0))};
  const profile=buildTemporalNeuralProfile([valid,wrongHorizon,wrongTarget,invalidSource,invalidTensor]);
  assert.equal(profile.resolved_samples,1);
  assert.equal(profile.probability_ready,false);
});


test('TCN regime fitting, member selection and calibration never cross BTC regimes',async()=>{
  const source=await readFile(new URL('../core/temporal-neural-brain.mjs',import.meta.url),'utf8');
  assert.ok(source.includes('const sharedTcnFit=sharedTcnTrainingSupported?fitEnsemble(sharedTrainingRows,{'));
  assert.ok(source.includes('const regimeFit=sharedTcnFit;'));
  assert.ok(!source.includes('fitEnsemble(regimeTraining,{'));
  assert.ok(source.includes('const sampleCountsByTime=new Map();'));
  assert.ok(source.includes('SHARED_GLOBAL_TIME_SPLIT_WITH_REGIME_LOCAL_AUXILIARY_TREE_SPLITS_V1'));
  assert.ok(source.includes('const memberSelectionRows=pooledMemberSelectionRows;'));
  assert.ok(source.includes('const calibrationRows=sharedCalibrationRows;'));
  assert.ok(!source.includes('const regimeFit=sharedResidualFit'));
  assert.ok(!source.includes('SHARED_TCN_MEMBER_SELECTION_BLOCK'));
  assert.ok(!source.includes('SHARED_SHARED_POOLED_CALIBRATION_BLOCK'));
});

test('DHDTech production acceptance requires both V5 and TCN scientific live gates',async()=>{
  const workflow=await readFile(new URL('../../.github/workflows/dhdtech-adaptive-trader-acceptance.yml',import.meta.url),'utf8');
  const preMoveWorkflow=await readFile(new URL('../../.github/workflows/pre-move-radar-acceptance.yml',import.meta.url),'utf8');
  const containerWorkflow=await readFile(new URL('../../.github/workflows/build224-container-runtime-smoke.yml',import.meta.url),'utf8');
  const validStart=workflow.indexOf('const valid=');
  const successBranch=workflow.indexOf('if(valid)',validStart);
  assert.ok(validStart>=0&&successBranch>validStart,'acceptance success gate must remain explicit');
  const validExpression=workflow.slice(validStart,successBranch);
  for(const gate of ['cognitiveSplitReady','sharedDatasetReady','neuralNetworkContract','v5NeuralLiveReady','neuralLiveReady','probabilityClaimSafe']){
    assert.ok(validExpression.includes(gate),'DHDTech success must require '+gate);
  }
  for(const gate of [
    'Number(neuralNetwork.validation?.required_brier_margin)>=0.003',
    'Number(neuralNetwork.holdout?.required_brier_margin)>=0.003',
    'Number(neuralNetwork.holdout_comparison?.required_brier_margin)>=0.003',
    'Number(temporalNetwork.validation?.required_brier_margin)>=0.003',
    'Number(temporalNetwork.holdout?.required_brier_margin)>=0.003',
    'Number(temporalComparison.required_brier_margin)>=0.003'
  ]){
    assert.ok(workflow.includes(gate),'DHDTech acceptance must enforce the declared 0.003 Brier margin: '+gate);
  }
  for(const gate of [
    'neuralNetwork.selected===true',
    'neuralNetwork.probability_ready===true',
    'neuralNetwork.live_eligibility_ready===true',
    'neuralNetwork.holdout_comparison?.passed===true',
    'temporalNetwork.selected===true',
    'temporalNetwork.probability_ready===true',
    'temporalNetwork.live_eligibility_ready===true',
    'temporalComparison.beats_pooled_logistic===true',
    'const pairedPnl=temporalComparison.paired_pnl_bootstrap||{};',
    'const pairedPnlReady=pairedPnl.passed===true&&pairedPnl.reason===null&&',
    'Number(pairedPnl.paired_sample_count)>=100',
    'Number(pairedPnl.independent_utc_day_blocks)>=20',
    'Number(pairedPnl.model_trade_count)>=20',
    'Number(pairedPnl.bootstrap_ci_95_lower_pct)>0',
    'Number(pairedPnl.one_sided_p_value)<=0.05',
    'Number(pairedPnl.bootstrap_iterations)>=5000',
    'Number(pairedPnl.round_trip_cost_pct)>=0.30',
    'Number(pairedPnl.probability_threshold)>=0.65',
    "pairedPnl.resampling_unit==='UTC_DAY_CLUSTER'",
    'pairedPnlReady;'
  ]){
    assert.ok(workflow.includes(gate),'DHDTech model acceptance must verify '+gate);
  }
  const adaptiveTriggers=workflow.slice(0,workflow.indexOf('\\nconcurrency:'));
  assert.ok(adaptiveTriggers.includes('\\n  workflow_dispatch:'),'Adaptive Trader live acceptance must remain manually dispatchable after deploy');
  assert.ok(!adaptiveTriggers.includes('\\n  push:'),'live Adaptive Trader acceptance must not block the deploy that it verifies');
  assert.ok(preMoveWorkflow.includes("if: github.event_name == 'workflow_dispatch'"),
    'Pre-Move live DHDTech acceptance must run only after deployment');
  assert.ok(!preMoveWorkflow.includes("contains(github.event.head_commit.message, 'trigger DHDTech redeploy')"),
    'a redeploy-marker push must not start a live check before Render deploys it');
  assert.ok(workflow.includes('phase2/core/cognitive-brain.mjs'));
  assert.ok(workflow.includes('phase2/core/temporal-neural-brain.mjs'));
  assert.ok(workflow.includes('const exactBuildCommit=Boolean(reportedBuildCommit)&&reportedBuildCommit===context.sha'));
  assert.ok(workflow.includes('const exactBuildSource=exactBuildCommit&&sourceFingerprintMatches&&!conflictingBuildCommit;'));
  assert.ok(workflow.includes('deploymentResponse.ok&&exactBuildSource&&'));
  assert.ok(containerWorkflow.includes('FIRST_PASSAGE_3PCT_BEFORE_MINUS_2PCT_4H_15M_V2'));
  assert.ok(workflow.includes('sharedComparison.sample_fingerprint===temporalNetwork.outer_sample_fingerprint'));
  assert.ok(workflow.includes('sharedComparison.shared_outer_split_applied===true'));
  assert.ok(containerWorkflow.includes('CONTAINER_SHARED_NEURAL_PHASE_IDENTITY_MISMATCH'));
  assert.ok(containerWorkflow.includes('sharedComparison.shared_phase_identity_matches!==true'));
  assert.ok(containerWorkflow.includes('!sharedPhaseFingerprintsMatch'));
  assert.ok(workflow.includes('sharedComparison.shared_phase_identity_matches===true'));
  assert.ok(workflow.includes('sharedPhaseFingerprintsMatch'));
  assert.ok(containerWorkflow.includes('temporal_paired_pnl_passed'));
  assert.ok(containerWorkflow.includes("pairedPnl.resampling_unit==='UTC_DAY_CLUSTER'"));
  assert.ok(containerWorkflow.includes('ADAPTIVE_TRADER_TEMPORAL_LIVE_GATE_WITHOUT_PAIRED_PNL'));
  assert.ok(containerWorkflow.includes("temporal_label_resolution==='15M_ONLY'"),
    'container smoke must verify the same uniform 15m target contract');
  assert.ok(containerWorkflow.includes("training_strategy==='SHARED_POOLED_TCN_TRAIN_ONLY_SELECTION_CALIBRATION_V1'"));
  assert.ok(containerWorkflow.includes('neural_residual_contributes===true'));
  assert.ok(workflow.includes('temporalNeuralContributionSafe'));
  assert.ok(workflow.includes('timeout-minutes: 65'));
  assert.ok(workflow.includes('55*60*1000'));
  for(const gate of [
    'fullUniverseCoverageReady',
    'sameEligibleUniverse',
    'sweepBelongsToThisAcceptance',
    'completedSweep.eligible_symbols_snapshot',
    'completedSweep.attempted_symbols',
    'completedSweep.failed_symbols',
    'paperTradingReady',
    'physicalDeviceDeliveryReady',
    'Number(push.fcm_devices)>=2',
    'Number(push.physical_device_receipt_count)>=2',
    'physical_device_receipt_window_ms',
    'push.physical_device_delivery_verified===true'
  ]){
    assert.ok(workflow.includes(gate),'DHDTech production acceptance must require '+gate);
  }
  assert.ok(workflow.includes('lastManualScanRequestedForScanAt'),
    'acceptance must drive bounded market scans to a complete universe sweep without duplicate requests');
});


test('TCN excludes mixed-resolution 5m first-passage labels from the 15m training target',()=>{
  const fiveMinute=sample(0,0,{up:true});
  const fifteenMinute={...sample(1,1,{up:false}),
    first_passage:{hit:'AMBIGUOUS_BOTH_LEVELS_IN_SAME_CANDLE',outcome:'FLAT',path_resolution:'5M'},
    outcome:'FLAT'};
  const profile=buildTemporalNeuralProfile([fiveMinute,fifteenMinute]);
  assert.equal(TEMPORAL_TARGET_DEFINITION,'FIRST_PASSAGE_3PCT_BEFORE_MINUS_2PCT_4H_15M_V2');
  assert.equal(profile.resolved_samples,1,
    'the model must reject any first-passage sample built at a different candle resolution');
  assert.equal(profile.temporal_label_resolution,'15M_ONLY');
  assert.equal(profile.probability_ready,false);
});

test('V5 and TCN use identical training, member-selection, calibration, validation and holdout rows',()=>{
  const rows=[];
  for(let group=0;group<40;group++){
    const riskOn=group%2===0;
    for(let index=0;index<40;index++){
      const up=index%4===0;
      const row=sample(group,index,{up});
      row.features={
        volume_ratio:up?2.2:0.8,
        trade_ratio:up?1.7:0.85,
        taker_buy_ratio:up?0.62:0.44,
        close_location:up?0.78:0.35,
        higher_low:up,
        breakout_above_prior_high:false,
        compression_ratio:up?0.68:1.12,
        relative_strength_vs_btc_pct:up?0.9:-0.45,
        recent_15m_return_pct:up?0.7:-0.2,
        return_3h_pct:up?1.1:-0.4,
        trend_aligned:up,
        micro_5m_available:true,
        micro_5m_taker_buy_ratio:up?0.61:0.43,
        micro_5m_return_pct:up?0.2:-0.15
      };
      row.temporal_sequence=row.temporal_sequence.map(step=>{
        const copy=step.slice();
        copy[19]=riskOn?1.35:-1.35;
        return copy;
      });
      rows.push(row);
    }
  }
  const profile=buildCognitiveLearningProfile(rows,{
    temporalSamples:rows,
    allowedOutcomeSources:[
      'CLOSED_CANDLE_4H_FIRST_PASSAGE_V1',
      'HISTORICAL_CLOSED_CANDLE_FIRST_PASSAGE_V1'
    ],
    minNeuralTrainingSamples:240,
    maxNeuralTrainingSamples:1280,
    iterations:40,
    neuralIterations:30,
    temporalOptions:{epochs:1,minimumHoldoutSamples:40,liveHoldoutSamples:150}
  });
  const temporal=profile.temporal_network;
  const neural=profile.neural_network;
  const phases=['training','member_selection','calibration','validation','holdout'];
  assert.equal(temporal.trained,true,JSON.stringify({
    status:temporal.status,training:temporal.training_samples,
    validation:temporal.validation_samples,holdout:temporal.holdout_samples
  }));
  assert.equal(neural.trained,true,JSON.stringify({
    training:neural.training_samples,selection:neural.selection_samples,
    calibration:neural.calibration_samples,reason:neural.status
  }));
  assert.equal(profile.comparison_contract.shared_outer_split_applied,true);
  assert.equal(profile.comparison_contract.sample_identity_matches,true);
  assert.equal(profile.comparison_contract.shared_phase_identity_matches,true);
  assert.equal(profile.comparison_contract.shared_phase_alignment_ready,true);
  assert.equal(neural.shared_phase_alignment_ready,true);
  assert.deepEqual(neural.shared_phase_sample_fingerprints,temporal.shared_model_stage_fingerprints);
  assert.equal(neural.training_samples,temporal.shared_model_training_samples);
  assert.equal(neural.selection_samples,temporal.shared_model_selection_samples);
  assert.equal(neural.calibration_samples,temporal.shared_model_calibration_samples);
  assert.equal(neural.shared_phase_sample_counts.validation,temporal.outer_validation_samples);
  assert.equal(neural.shared_phase_sample_counts.holdout,temporal.outer_holdout_samples);
  for(const phase of phases){
    assert.equal(
      neural.shared_phase_sample_fingerprints[phase],
      temporal.shared_model_stage_fingerprints[phase],
      phase+' fingerprint must be identical across V5 and TCN'
    );
  }
  assert.equal(neural.refit_training_samples,0,
    'selection rows must never be added to V5 gradient-training rows');
  assert.ok(neural.max_training_outcome_resolved_at<neural.training_cutoff_at);
  assert.ok(neural.training_cutoff_at<neural.member_selection_cutoff_at);
  assert.ok(neural.member_selection_cutoff_at<neural.calibration_cutoff_at);
  assert.ok(neural.calibration_cutoff_at<=profile.validation_start_at);
});
