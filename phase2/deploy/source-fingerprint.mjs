import {createHash} from 'node:crypto';
import {lstat,readdir,readFile,readlink} from 'node:fs/promises';
import {basename,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';

export const DHDTECH_SOURCE_FINGERPRINT_SCHEMA='RADARX_DHDTECH_SOURCE_FINGERPRINT_V1';
const INPUTS=['package.json','package-lock.json','phase1','phase2'];

const FULL_GIT_SHA=/^[a-f0-9]{40}$/i;

/**
 * Resolve an exact source revision from builder metadata. Some Git-backed
 * container builders expose the deployed revision as GIT_REV rather than the
 * Render/GitHub/DHDTech-specific variables. Reject abbreviated or malformed
 * values so deployment acceptance never mistakes a partial revision for an
 * exact commit identity.
 */
export function resolveDhdtechBuildCommit({embeddedCommit=null,env=process.env}={}){
  // Prefer the revision supplied to this running deployment over the
  // image's embedded fallback. DHDTech may reuse an older image-identity file
  // when its build metadata is not injected, while the operator pins the exact
  // deployed Git revision through DHDTECH_BUILD_COMMIT.
  const candidates=[
    env.DHDTECH_BUILD_COMMIT,
    env.RENDER_GIT_COMMIT,env.GIT_COMMIT,env.GIT_REV,env.CI_COMMIT_SHA,
    env.GITHUB_SHA,env.SOURCE_COMMIT,env.SOURCE_VERSION,
    env.RADARX_BUILD_COMMIT,env.DHDTECH_GIT_COMMIT_SHA,env.COMMIT_SHA,
    env.RAILWAY_GIT_COMMIT_SHA,env.VERCEL_GIT_COMMIT_SHA,
    embeddedCommit
  ];
  for(const candidate of candidates){
    const value=String(candidate??'').trim();
    if(FULL_GIT_SHA.test(value))return value.toLowerCase();
  }
  return null;
}

async function collectInput(rootDir,absolutePath,files){
  const stat=await lstat(absolutePath);
  const relativePath=relative(rootDir,absolutePath).split(sep).join('/');
  if(stat.isDirectory()){
    // Mirrors Docker's **/tests/ exclusion in .dockerignore.
    if(basename(absolutePath)==='tests')return;
    const entries=(await readdir(absolutePath,{withFileTypes:true}))
      .sort((left,right)=>left.name.localeCompare(right.name));
    for(const entry of entries)await collectInput(rootDir,join(absolutePath,entry.name),files);
    return;
  }
  if(stat.isSymbolicLink()){
    files.push({path:relativePath,content:Buffer.from('SYMLINK\0'+await readlink(absolutePath))});
    return;
  }
  if(stat.isFile())files.push({path:relativePath,content:await readFile(absolutePath)});
}

export async function computeDhdtechSourceFingerprint({rootDir=process.cwd()}={}){
  const root=resolve(rootDir);
  const files=[];
  for(const input of INPUTS){
    const absolutePath=resolve(root,input);
    try{
      await collectInput(root,absolutePath,files);
    }catch(error){
      if(error?.code==='ENOENT')throw new Error('DHDTECH_SOURCE_FINGERPRINT_INPUT_MISSING:'+input);
      throw error;
    }
  }
  files.sort((left,right)=>left.path.localeCompare(right.path));
  const hash=createHash('sha256');
  let byteCount=0;
  for(const file of files){
    hash.update(file.path);
    hash.update('\0');
    hash.update(String(file.content.length));
    hash.update('\0');
    hash.update(file.content);
    hash.update('\0');
    byteCount+=file.content.length;
  }
  return {schema:DHDTECH_SOURCE_FINGERPRINT_SCHEMA,fingerprint:hash.digest('hex'),file_count:files.length,byte_count:byteCount};
}

const invokedPath=process.argv[1]?resolve(process.argv[1]):'';
if(invokedPath===fileURLToPath(import.meta.url)){
  const result=await computeDhdtechSourceFingerprint();
  if(process.argv.includes('--fingerprint'))console.log(result.fingerprint);
  else console.log(JSON.stringify(result));
}
