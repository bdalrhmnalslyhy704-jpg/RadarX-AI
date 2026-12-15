import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

test('expanded trainer validates every current Spot candidate and all historical no-row exclusions',async()=>{
  const trainer=await readFile(new URL('../tools/train-neural-closure-models.mjs',import.meta.url),'utf8');
  assert.ok(trainer.includes('const candidateSymbols=Array.isArray(input.universe?.candidate_symbols)'));
  assert.ok(trainer.includes('const candidateResultSymbols=Array.isArray(input.universe?.symbol_results)'));
  assert.ok(trainer.includes("item?.status==='EXCLUDED_NO_TRAINABLE_EVENT_ROWS'"));
  assert.ok(trainer.includes('candidateUniverseAccountingValid'));
  assert.ok(trainer.includes('sameSymbolSet(candidateSymbols,[...includedSymbols,...excludedSymbols])'));
  assert.ok(trainer.includes('candidateResultsHaveOnlyKnownStatuses'));
  assert.ok(trainer.includes('candidateSymbols.length<=maximumCandidateSymbols'));
});

test('expanded trainer accepts only the historically eligible symbols, without hiding candidate omissions',async()=>{
  const trainer=await readFile(new URL('../tools/train-neural-closure-models.mjs',import.meta.url),'utf8');
  const start=trainer.indexOf('const expandedCandidateUniverseValid=');
  const end=trainer.indexOf(';\n  const validCandidateUniverse=',start);
  assert.ok(start>=0&&end>start);
  const guard=trainer.slice(start,end);
  assert.ok(guard.includes('candidatePrefilter.eligibility_basis==='));
  assert.ok(guard.includes('candidatePrefilter.all_eligible_candidates_included===true'));
  assert.ok(guard.includes('includedSymbols.length===selectedSymbols.length'));
  assert.ok(guard.includes('candidateSymbols.length<=maximumCandidateSymbols'));
  assert.ok(guard.includes("candidatePrefilter.hard_cap_failure_mode==='FAIL_CLOSED_NO_TOP_N_TRUNCATION'"));
  assert.ok(trainer.includes('ALL_CURRENTLY_TRADING_BINANCE_SPOT_USDT_PAIRS_EXCLUDING_STABLE_AND_LEVERAGED_BASE_ASSETS_WITH_AT_LEAST_ONE_VALID_POINT_IN_TIME_HISTORICAL_24H_EVENT_V4'));
});

test('all-eligible collection does not reject a pair solely because it has fewer than 60 valid historical events',async()=>{
  const collector=await readFile(new URL('../tools/build-neural-closure-dataset.mjs',import.meta.url),'utf8');
  assert.ok(collector.includes('const minimumValidEvents=allEligibleMode&&!args.prospectiveOnly'));
  assert.ok(collector.includes("?1:Math.max(60,Math.ceil(availableDecisionCount*0.10))"));
  assert.ok(collector.includes("status:'EXCLUDED_NO_TRAINABLE_EVENT_ROWS'"));
  assert.ok(collector.includes('candidate_symbols:universe.selected.map'));
  assert.ok(collector.includes('symbols:trainingUniverseSymbols.map'));
});
