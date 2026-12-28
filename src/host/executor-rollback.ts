import {createHash} from 'node:crypto';
import {lstat,readdir,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import type {ExecutorRelease} from './executor-handoff.js';

/** Additional guard for candidate startup writes outside native history.
 * Keep only a digest of filesystem metadata, including inode change times
 * (a write followed by restoring the old bytes is still a write). Never
 * follow links or read credentials. Missing or ambiguous evidence disables
 * rollback without preventing a compatible upgrade. */
export async function rollbackSnapshot(paths:readonly string[],lockRoot?:string):Promise<string|undefined>{
  const digest=createHash('sha256');
  let budget=20000,bytes=8*1024*1024;
  const deadline=performance.now()+3000;
  const visit=async(path:string):Promise<void>=>{
    bytes-=Buffer.byteLength(path)+128;
    if(--budget<0||bytes<0||performance.now()>deadline)throw Error('Rollback evidence exceeds budget');
    const before=await lstat(path,{bigint:true});
    if(!before.isFile()&&!before.isDirectory())throw Error('Unsupported rollback source');
    // Pi creates and drops temporary settings locks in its agent root.
    // Require its identity, mode, entry names and every file stamp intact.
    const stamp=[before.dev,before.ino,before.mode,
      ...(path===lockRoot&&before.isDirectory()?[]:[before.size,before.mtimeNs,before.ctimeNs])].join(':');
    digest.update(JSON.stringify([path,stamp]));
    if(before.isDirectory()){
      if(await realpath(path)!==path)throw Error('Untrusted rollback source');
      const entries=await readdir(path);
      if(entries.length>budget)throw Error('Rollback evidence exceeds budget');
      for(const name of entries.sort())await visit(join(path,name));
      const after=await lstat(path,{bigint:true});
      if(before.dev!==after.dev||before.ino!==after.ino||before.ctimeNs!==after.ctimeNs)
        throw Error('Rollback source changed');
    }
  };
  try{
    for(const path of new Set(paths))await visit(path);
    return digest.digest('hex');
  }catch{return undefined;}
}

/** Capture the actual unpinned command before launching it. Preflight
 * subsequently hashes those exact files against the qualified artifact.
 * A replacement at the same path cannot establish a predecessor. */
export async function launchWitness(engine:ExecutorRelease['engine'],cli:string,extensions:readonly string[]=[]){
  try{
    const paths=await Promise.all([cli,...extensions].map(path=>realpath(path)));
    const before=await rollbackSnapshot(paths);
    if(!before)return;
    return async (release:ExecutorRelease)=>release.engine===engine&&
      JSON.stringify(paths)===JSON.stringify([release.cli.path,...(release.extensions??[]).map(item=>item.path)])&&
      before===await rollbackSnapshot(paths);
  }catch{return undefined;}
}
