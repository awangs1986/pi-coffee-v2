import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {link,lstat,open,realpath,unlink} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {releaseVersion} from './release.js';

type Area='intents'|'receipts'|'claims';
export const rollbackId=(id:unknown):id is string=>typeof id==='string'&&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
export const rollbackOwner=(owner:unknown):owner is string=>typeof owner==='string'&&
  /^(id:[1-9]\d*|login:[a-z0-9_.-]+)$/.test(owner);
export const intentDigest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export interface RollbackRequest {
  operationId:string;key:string;plugin:'runner.inspect'|'desktop-runner'|null;
  generation:number;planSha256:string;version:string;commit:string;confirmed:true;
}
export interface RollbackIntent {
  schemaVersion:1;owner:string;expiresAt:number;request:RollbackRequest;
}
export function rollbackRequest(value:unknown):value is RollbackRequest{
  const v=value as RollbackRequest;
  return !!v&&typeof v==='object'&&!Array.isArray(v)&&
    Object.keys(v).sort().join(',')==='commit,confirmed,generation,key,operationId,planSha256,plugin,version'&&
    v.confirmed===true&&rollbackId(v.operationId)&&typeof v.key==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(v.key)&&
    (v.plugin===null||v.plugin==='runner.inspect'||v.plugin==='desktop-runner')&&
    typeof v.planSha256==='string'&&/^[a-f0-9]{64}$/.test(v.planSha256)&&
    typeof v.commit==='string'&&/^[a-f0-9]{40}$/.test(v.commit)&&releaseVersion(v.version)!=='unknown'&&
    Number.isSafeInteger(v.generation)&&v.generation>=0&&v.generation<Number.MAX_SAFE_INTEGER;
}

async function location(root:string,area:Area,id:string){
  if(!isAbsolute(root)||!rollbackId(id))throw Error('Invalid rollback store');
  const dir=join(root,area);
  for(const path of [root,dir]){
    const stat=await lstat(path);
    if(!stat.isDirectory()||stat.uid!==process.getuid?.()||(stat.mode&0o777)!==0o700||await realpath(path)!==path)
      throw Error('Unsafe rollback store');
  }
  return {file:join(dir,id+'.json'),dir};
}

export async function readRollback(root:string,area:Area,id:string){
  const {file}=await location(root,area,id);
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    .catch(error=>{if(error.code!=='ENOENT')throw error;return undefined;});
  if(!handle)return;
  try{
    const stat=await handle.stat();
    if(!stat.isFile()||stat.uid!==process.getuid?.()||stat.nlink!==1||(stat.mode&0o777)!==0o600||stat.size>4096)
      throw Error('Unsafe rollback record');
    const data=Buffer.alloc(stat.size);
    if((await handle.read(data,0,data.length,0)).bytesRead!==data.length)throw Error('Short rollback read');
    const value=JSON.parse(data.toString());
    if(!value||value.schemaVersion!==1||!rollbackOwner(value.owner)||
      (area==='intents'?(!rollbackRequest(value.request)||value.request.operationId!==id||
        !Number.isSafeInteger(value.expiresAt)):value.operationId!==id))throw Error('Invalid rollback record');
    return value;
  }finally{await handle.close();}
}

// Publish once. A crash or an ambiguous receipt never authorizes replacing
// another request or taking a second claim on the same controller operation.
export async function publishRollback(root:string,area:Area,id:string,value:unknown){
  const {file,dir}=await location(root,area,id);
  const temporary=join(dir,'.'+randomUUID()+'.tmp'),handle=await open(temporary,'wx',0o600);
  try{
    try{await handle.writeFile(JSON.stringify(value));await handle.sync();}finally{await handle.close();}
    try{await link(temporary,file);}
    catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')return false;throw error;}
  }finally{await unlink(temporary);}
  const directory=await open(dir,constants.O_RDONLY|constants.O_DIRECTORY);
  try{await directory.sync();}finally{await directory.close();}
  return true;
}
