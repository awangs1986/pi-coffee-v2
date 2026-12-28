import {readdir,realpath} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {durableJson,exists,readJson,sha} from './restore-files.js';
import type {FileLease} from './linux-file-lease.js';
import {sourceGroupLockIdentity} from './source-group-lock.js';
import type {NativeScanCounts,NativeCustodyState} from './native-custody.js';
import {custodyLayers} from './custody-layers.js';

export type CustodyHistory={members:string;seal?:string};
export type CustodyBaseline=CustodyHistory&{otherMembers?:string[]};
type Checkpoint={schema:2;base:string;sealed:number;active:string[]};
type Layers=NonNullable<Awaited<ReturnType<typeof custodyLayers>>>;
const digest=(value:unknown)=>sha(JSON.stringify(value));
const unresolved=()=>Error('Host native writers unresolved');
const index=(root:string,hash:string)=>join(dirname(root),'writers-index-'+hash+'.json');
const valid=(hash:string)=>typeof hash==='string'&&/^[a-f0-9]{64}$/.test(hash);
const pending=new WeakMap<CustodyHistory,{record:Checkpoint;base?:string[]}>();

async function load(root:string,hash:string):Promise<Checkpoint|string[]|undefined>{
 if(!valid(hash))throw unresolved();
 const value=await readJson(index(root,hash)).catch(()=>undefined);
 if(value&&digest(value)===hash&&(Array.isArray(value)||value.schema===2&&valid(value.base)&&
    Number.isSafeInteger(value.sealed)&&value.sealed>0&&Array.isArray(value.active)))return value;
}

// Upper directories are the durable set of mutable launches. Never discard a
// terminal one on a writable filesystem. Promotion requires a new block seal.
async function activity(root:string,layers:Layers){
 const entries=await readdir(layers.upper,{withFileTypes:true});
 const names=[];
 for(const entry of entries){
  if(!entry.isDirectory()||await exists(join(layers.lower,entry.name))||!await exists(join(root,entry.name)))throw unresolved();
  names.push(entry.name);
 }
 return names.sort();
}

/** The short index points at the last full membership proof. Its digest and
 * seal must agree with every owner's record. A fast pass never enumerates the
 * lower directory or opens a historical launch, even to verify membership. */
export async function verifyCustodyHistory(root:string,lock:string,lease:FileLease,
 previous:CustodyBaseline|undefined,counts:NativeScanCounts,
 inspect:(active?:ReadonlySet<string>)=>Promise<NativeCustodyState>,context?:string,allowSeal=true):Promise<CustodyHistory>{
 lease.assertHeld();
 if(lease.mode!=='exclusive'||await realpath(root)!==root)throw unresolved();
 const required=new Set(previous?[previous.members,...previous.otherMembers??[]]:[]);
 const layers=allowSeal?await custodyLayers(root):undefined;
 const seal=(record:Checkpoint)=>digest([layers?.identity,sourceGroupLockIdentity(lock),context,record]);
 const publish=(record:Checkpoint,base?:string[])=>{
  const result={members:digest(record),seal:seal(record)};
  pending.set(result,{record,base});
  return result;
 };
 counts.historyEntries=0;
 let active:string[]|undefined;
 if(layers){
  try{active=await activity(root,layers);}catch{counts.fallbackMembership=1;}
  if(active)counts.activeEntries=active.length;
 }
 if(layers&&active&&previous?.seal&&required.size===1){
  const prior=await load(root,previous.members);
  if(prior&&!Array.isArray(prior)&&previous.seal===seal(prior)){
   const present=new Set(active);
   if(prior.active.every(name=>present.has(name))){
    const state=await inspect(present);
    if(state.state!=='quiescent')throw unresolved();
    lease.assertHeld();
    if((await custodyLayers(root))?.identity!==layers.identity||
       digest(await activity(root,layers))!==digest(active))throw unresolved();
    counts.sealed=prior.sealed;
    counts.found+=prior.sealed;
    lease.assertHeld();
    return publish({...prior,active});
   }
   counts.fallbackMembership=1;
  }else counts.fallbackCheckpoint=1;
 }else if(!layers)counts.fallbackWritable=1;
 else if(!counts.fallbackMembership)counts.fallbackBaseline=1;

 const names=(await readdir(root)).sort(),members=digest(names);
 counts.historyEntries=names.length;
 // A failure to prove membership still forces a full inspection. A successful
 // scan of what remains cannot by itself excuse a previously known loss.
 const state=await inspect();
 if(state.state!=='quiescent')throw unresolved();
 let base:string[]|undefined,record:Checkpoint|undefined;
 if(layers&&active){
  base=(await readdir(layers.lower)).sort();
  if(!base.includes('group-lock.json')||base.length<2||digest([...base,...active].sort())!==members)throw unresolved();
  record={schema:2,base:digest(base),sealed:base.length-1,active};
 }
 const current=new Set(names);
 for(const hash of required){
  if(hash===members||record&&hash===digest(record))continue;
  const prior=await load(root,hash);
  if(!prior)throw unresolved();
  if(!Array.isArray(prior)&&prior.active.some(id=>!current.has(id)))throw unresolved();
  const priorNames=Array.isArray(prior)?prior:await load(root,prior.base);
  if(!Array.isArray(priorNames)||priorNames.some(id=>!current.has(id)))throw unresolved();
 }
 if(record){
  const subset=await inspect(new Set(record.active));
  if(subset.state!=='quiescent'){
   // A retired generation still in the upper layer may only use full reads.
   if(subset.state==='active'||(await inspect()).state!=='quiescent')throw unresolved();
   counts.fallbackMembership=1;
   record=undefined;
  }else{
   counts.compared=record.sealed;
   counts.found+=record.sealed;
  }
 }
 lease.assertHeld();
 if(digest((await readdir(root)).sort())!==members||layers&&
   ((await custodyLayers(root))?.identity!==layers.identity||
    active&&digest(await activity(root,layers))!==digest(active)))throw unresolved();
 lease.assertHeld();
 return record?publish(record,base):{members};
}

// Publish the long index once per full scan. Indexing is allowed only after
// the owner accepts a handoff. A damaged original is never overwritten.
export async function saveCustodyIndex(backup:string,history:CustodyHistory){
 const root=join(backup,'personal/writers');
 const checkpoint=pending.get(history);
 async function save(hash:string,value:Checkpoint|string[]){
  const file=index(root,hash);
  if(!await exists(file))await durableJson(file,value);
  else if(!await load(root,hash))delete history.seal;
 }
 if(checkpoint){
  if(checkpoint.base)await save(checkpoint.record.base,checkpoint.base);
  await save(history.members,checkpoint.record);
  if(!history.seal){
   // If the short index was corrupt, stay on the legacy full format.
   const names=(await readdir(root)).sort();
   if(digest(names)!==digest([...(checkpoint.base??[]),...checkpoint.record.active].sort()))throw unresolved();
   history.members=digest(names);
   await save(history.members,names);
  }
  return;
 }
 if(await exists(index(root,history.members)))return;
 const names=(await readdir(root)).sort();
 if(digest(names)!==history.members)throw unresolved();
 await durableJson(index(root,history.members),names);
}
