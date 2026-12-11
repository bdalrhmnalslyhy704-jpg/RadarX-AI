import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {computeDhdtechSourceFingerprint,DHDTECH_SOURCE_FINGERPRINT_SCHEMA,resolveDhdtechBuildCommit} from '../deploy/source-fingerprint.mjs';

test('DHDTech source fingerprint is deterministic and matches Docker production inputs',async()=>{
  const root=await mkdtemp(join(tmpdir(),'radarx-dhdtech-source-fingerprint-'));
  try{
    await mkdir(join(root,'phase1','tests'),{recursive:true});
    await mkdir(join(root,'phase2','tests'),{recursive:true});
    await mkdir(join(root,'phase2','deploy'),{recursive:true});
    await writeFile(join(root,'package.json'),'{"name":"fixture"}');
    await writeFile(join(root,'package-lock.json'),'{"lockfileVersion":3}');
    await writeFile(join(root,'phase1','engine.mjs'),'export const engine=224;');
    await writeFile(join(root,'phase1','tests','ignored.test.mjs'),'ignored one');
    await writeFile(join(root,'phase2','server.mjs'),'export const server=224;');
    await writeFile(join(root,'phase2','tests','ignored.test.mjs'),'ignored two');
    const first=await computeDhdtechSourceFingerprint({rootDir:root});
    const repeat=await computeDhdtechSourceFingerprint({rootDir:root});
    assert.equal(first.schema,DHDTECH_SOURCE_FINGERPRINT_SCHEMA);
    assert.equal(first.fingerprint,repeat.fingerprint);
    assert.equal(first.file_count,4);
    await writeFile(join(root,'phase2','tests','ignored.test.mjs'),'changed excluded test');
    const excludedChange=await computeDhdtechSourceFingerprint({rootDir:root});
    assert.equal(excludedChange.fingerprint,first.fingerprint);
    await writeFile(join(root,'phase2','server.mjs'),'export const server=225;');
    const changedProduction=await computeDhdtechSourceFingerprint({rootDir:root});
    assert.notEqual(changedProduction.fingerprint,first.fingerprint);
  }finally{
    await rm(root,{recursive:true,force:true});
  }
});


test('DHDTech build identity resolves a full Git-backed GIT_REV without accepting abbreviated SHAs',()=>{
  const expected='e5974786e80a99b1cf03eb3a416b65da796f30c3';
  assert.equal(resolveDhdtechBuildCommit({env:{GIT_REV:expected}}),expected);
  assert.equal(resolveDhdtechBuildCommit({env:{GIT_REV:'e597478',SOURCE_COMMIT:expected}}),expected);
  assert.equal(resolveDhdtechBuildCommit({embeddedCommit:expected,env:{GIT_REV:'a'.repeat(40)}}),'a'.repeat(40),
    'the live builder revision must override a stale image-embedded identity');
  assert.equal(resolveDhdtechBuildCommit({embeddedCommit:'a'.repeat(40),env:{
    DHDTECH_BUILD_COMMIT:expected,GIT_REV:'a'.repeat(40),GIT_COMMIT:'a'.repeat(40)
  }}),expected,'the explicit runtime deployment SHA must override stale builder and image metadata');
  assert.equal(resolveDhdtechBuildCommit({env:{GIT_REV:'not-a-commit'}}),null);
});
