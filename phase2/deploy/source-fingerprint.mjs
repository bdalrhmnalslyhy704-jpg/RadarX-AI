import {createHash} from 'node:crypto';
import {lstat,readdir,readFile,readlink} from 'node:fs/promises';
import {basename,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';

export const DHDTECH_SOURCE_FINGERPRINT_SCHEMA='RADARX_DHDTECH_SOURCE_FINGERPRINT_V1';
const INPUTS=['package.json','package-lock.json','phase1','phase2'];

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
