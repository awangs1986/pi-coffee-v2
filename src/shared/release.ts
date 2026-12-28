import {releaseVersion} from './release-version.mjs';
export {releaseVersion};
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
export function releaseCommit(value:unknown):string {return typeof value==='string'&&/^[a-f0-9]{7,40}$/.test(value)?value:'unknown';}
/** Whitelist public commit identity; paths, tokens and arbitrary manifest fields never escape. */
export async function readReleaseCommit(directory:string,file='release.json'):Promise<string>{
 return (await readReleaseIdentity(directory,file)).commit;
}

/** Older releases keep an unknown formal version; never infer it from main. */
export async function readReleaseIdentity(directory:string,file='release.json'):Promise<{commit:string;version:string}>{
 try{const value=JSON.parse(await readFile(join(directory,file),'utf8'));return {commit:releaseCommit(value.sourceCommit),version:releaseVersion(value.version)};}catch{return {commit:'unknown',version:'unknown'};}
}

export interface BusinessReleaseObserver {
  observe?(): {ready:boolean;commit?:string;version?:string};
}

/** A rolling worker may differ from its resident entry. If the worker is
 * unavailable its entry's manifest cannot stand in as evidence of readiness. */
export async function readBusinessRelease(directory:string,business?:BusinessReleaseObserver){
  if(!business?.observe)return readReleaseIdentity(directory);
  try{
    const current=business.observe();
    const commit=releaseCommit(current.commit),version=releaseVersion(current.version);
    if(current.ready===true&&commit.length===40&&version!=='unknown')return {commit,version};
  }catch{/* No current observation. */}
  return {commit:'unknown',version:'unknown'};
}
