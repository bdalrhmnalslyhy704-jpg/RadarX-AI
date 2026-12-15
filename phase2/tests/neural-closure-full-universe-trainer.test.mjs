import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

test('expanded trainer requires every selected eligible Spot pair to have included training rows',async()=>{
  const trainer=await readFile(new URL('../tools/train-neural-closure-models.mjs',import.meta.url),'utf8');
  assert.ok(trainer.includes('Number(candidatePrefilter.eligible_candidate_count)==='));
  assert.ok(trainer.includes('Number(candidatePrefilter.selected_candidate_count)===selectedSymbols.length'));
  assert.ok(trainer.includes('includedSymbols.length===selectedSymbols.length'));
  assert.ok(trainer.includes('includedSymbols.every(symbol=>selectedSymbols.includes(symbol))'));
  assert.ok(trainer.includes('!validCandidateUniverse||!cohortSamplingValid'));
});

test('expanded trainer does not accept a truncated or partially rejected eligible universe',async()=>{
  const trainer=await readFile(new URL('../tools/train-neural-closure-models.mjs',import.meta.url),'utf8');
  const start=trainer.indexOf('const expandedCandidateUniverseValid=');
  const end=trainer.indexOf(';\n  const validCandidateUniverse=',start);
  assert.ok(start>=0&&end>start);
  const guard=trainer.slice(start,end);
  assert.ok(guard.includes('candidatePrefilter.all_eligible_candidates_included===true'));
  assert.ok(guard.includes('includedSymbols.length===selectedSymbols.length'));
  assert.ok(guard.includes("candidatePrefilter.hard_cap_failure_mode==='FAIL_CLOSED_NO_TOP_N_TRUNCATION'"));
  assert.ok(guard.includes('selectedSymbols.length<=maximumCandidateSymbols'));
});
