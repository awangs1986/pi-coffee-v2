import {lstat,readdir,realpath} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {join,resolve} from 'node:path';
import {normalizeUsername} from '../shared/identity.js';
import {QueueStore,type StoredInput} from './queue-store.js';
import {LEGACY_BACKUP_SCOPE} from './backup.js';
import {managedScopeLayout} from './managed-source-layout.js';
import {openReceiptStore} from './receipt-store.js';
import type {Conversation} from './workspaces.js';
import {exists,readJson,sha} from './restore-files.js';

export type MaintenanceRoots={workdir:string;projectRoot:string;sessionRoot?:string;
 runnerRoot:string;desktopRoots:string[];managedParent?:string};
type Active=ReadonlyMap<string,ReadonlyMap<string,readonly string[]>>;

export function maintenanceBinding(task:Conversation){
 return sha(JSON.stringify([task.id,task.cwd,task.taskRoot,task.workspaceKind,task.engine,task.nativeBinding,
  task.repositoryRevision,task.preparationId,task.recoveryReceipt,task.archived,task.workspaceRemoved,
  task.cleanupStarted,task.quiesced,task.creationState,task.runState,task.lastRunStatus]));
}
const unknown=()=>Error('unknown_delivery');

// Stable across shutdown and rollback. The active Host separately pins
// dev/ino at the interrupt boundary. A disk can be renumbered on recovery,
// so its live device number must not become a persistent task identity.
async function continuityBinding(name:string,task:Conversation){
 let inode:string|undefined;
 if(task.cwd&&!task.workspaceRemoved){
  const info=await lstat(task.cwd,{bigint:true}).catch(error=>{
   if(error.code!=='ENOENT')throw error;
  });
  if(info){
   if(!info.isDirectory()||await realpath(task.cwd)!==task.cwd)throw unknown();
   inode=String(info.ino);
  }
 }
 const engine=task.engine??'pi';
 return sha(JSON.stringify([name,task.id,engine,task.nativeBinding?.id??(engine==='pi'?task.id:undefined),
  task.cwd,inode,task.taskRoot,task.workspaceKind,task.repositoryRevision,task.preparationId,
  task.recoveryReceipt?.operationId,task.recoveryReceipt?.digest,task.contextReset?.id,
  task.takeoverSegments?.at(-1)?.id,task.workspaceRemoved===true]));
}

export function queueEvidence(queues:StoredInput[][]){
 const held:string[][]=[],seen=new Set<string>();
 let pending=0,uncertain=0;
 for(const rows of queues){
  if(!Array.isArray(rows))throw unknown();
  const keys=[];
  for(const row of rows){
   if(row?.status==='pending'||row?.status==='failed'&&row.delivery==='unsent'&&row.held===undefined){
    pending++;continue;
   }
   if(row?.status!=='failed'||row.held!==true||![undefined,'unsent'].includes(row.delivery)||
    typeof row.id!=='string'||!row.id||!Number.isSafeInteger(row.revision)||row.revision<1||seen.has(row.id)){
    uncertain++;continue;
   }
   seen.add(row.id);keys.push(sha(JSON.stringify(row)));
  }
  held.push(keys);
 }
 return {pending,unknown:uncertain,held:seen.size,digest:sha(JSON.stringify(held))};
}

async function devicesPending(root:string,kind:'desktop'|'tools'){
 const db=await openReceiptStore(root,kind,true).catch(e=>{if(e.code!=='ENOENT')throw e;});
 if(!db)return false;
 try{
  if(kind==='desktop')return !!db.prepare('SELECT 1 FROM input WHERE unresolved<>0 LIMIT 1').get();
  const table=(name:string)=>db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(name);
  return !!(table('dispatch')&&db.prepare("SELECT 1 FROM dispatch WHERE status='effect_unknown' LIMIT 1").get()||
   table('revoked')&&db.prepare('SELECT 1 FROM revoked WHERE confirmed<>1 LIMIT 1').get());
 }finally{db.close();}
}

async function commandEvidence(path:string,requests:readonly string[]|undefined,queue:StoredInput[],generation:string){
 if(!await exists(path))return {uncertain:false,receipt:undefined};
 const {DatabaseSync}=await import('node:sqlite');
 const original=await lstat(path);
 // A journal writer can hold an exclusive lock for a short commit. Yield
 // between read-only observations, never waiting synchronously on the Host.
 const pauses=[20,60];
 for(let attempt=0;;attempt++){
  const info=attempt?await lstat(path):original;
  if(info.dev!==original.dev||info.ino!==original.ino||!info.isFile()||info.nlink!==1||
    info.uid!==process.getuid?.()||info.mode&0o077||await realpath(path)!==path)throw unknown();
  try{
   const db=new DatabaseSync(path,{readOnly:true});
   try{return inspect(db);}finally{db.close();}
  }catch(error){
   if((error as {errcode?:number}).errcode!==5||attempt>=pauses.length)throw error;
  }
  await delay(pauses[attempt]);
 }
 function inspect(db:import('node:sqlite').DatabaseSync){
  let receipt:string|undefined;
  for(const row of db.prepare('SELECT id,body,inputDigest FROM receipts WHERE generation=?').iterate(generation)){
   const command=JSON.parse(String(row.body));
   if(command.requestId!==row.id)throw unknown();
   if(command.state==='running'&&requests?.includes(command.requestId)){
    receipt=sha(JSON.stringify([generation,row.body,row.inputDigest]));continue;
   }
   if(['settled','cancelled'].includes(command.state)||
    command.state==='accepted'&&queue.some(item=>item.requestId===row.id))continue;
   return {uncertain:true,receipt};
  }
  return {uncertain:false,receipt};
 }
}

/** Passive all-scope census. Opening Workspaces here would reconcile a cold
 * task, destroying the very evidence the preflight is supposed to inspect. */
export async function observeMaintenance(roots:MaintenanceRoots,active:Active){
 const base=resolve(roots.managedParent?join(roots.managedParent,'scopes'):roots.workdir);
 const scopes=new Map<string,string>();
 scopes.set('',resolve(roots.projectRoot));
 for(const item of await readdir(base,{withFileTypes:true})){
  if(normalizeUsername(item.name)!==item.name)continue;
  if(item.isSymbolicLink())throw unknown();
  if(!item.isDirectory())continue;
  const projects=join(base,item.name,...(roots.managedParent?['work']:[]),'projects');
  if(await exists(join(projects,'.coffee')))scopes.set(item.name,projects);
 }
 for(const scope of active.keys())if(!scopes.has(scope))throw unknown();
 if(!scopes.size||new Set(scopes.values()).size!==scopes.size)throw unknown();
 const queues:StoredInput[][]=[],identities:string[]=[],bindings:string[]=[];
 const running=new Map<string,{binding:string;receipt?:string;held:string[]}>();
 let tasks=0,devices=false,writes=false,uncertain=0;
 for(const name of [...scopes.keys()].sort()){
  const folder=join(scopes.get(name)!,'.coffee'),state=join(folder,'state.json');
  const runner=roots.managedParent?managedScopeLayout(roots.managedParent,name||LEGACY_BACKUP_SCOPE).runners:roots.sessionRoot?
   join(roots.sessionRoot,name,'runners'):join(roots.runnerRoot,...(name?['users',name]:['default']));
  for(const location of [runner,join(runner,'sshme')])devices||=await devicesPending(location,'tools');
  identities.push(sha(JSON.stringify([name,folder])));
  if(!await exists(folder)){if(active.get(name)?.size)throw unknown();continue;}
  if(await realpath(folder)!==folder)throw unknown();
  const data=await exists(state)?await readJson(state):{version:2,conversations:[],projects:[]};
  if(![1,2].includes(data.version)||!Array.isArray(data.conversations)||!Array.isArray(data.projects))throw unknown();
  const ids=new Set<string>(),files=new Set<string>(),directory=join(folder,'input-queues');
  const store=new QueueStore(directory);
  const sorted=[...data.conversations].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  for(const task of sorted){
   const id=task.id;
   if(typeof id!=='string'||!id||ids.has(id))throw unknown();
   ids.add(id);tasks++;
   const file=sha(id)+'.json',path=join(directory,file);
   files.add(file);
   if(await exists(path)){
    const info=await lstat(path);
    if(!info.isFile()||info.uid!==process.getuid?.()||info.nlink!==1||info.mode&0o077||await realpath(path)!==path)throw unknown();
   }
   const rows=await store.read(id);
   queues.push(rows);
   bindings.push(await continuityBinding(name,task));
   identities.push(sha(JSON.stringify([name,id,task.recoveryReceipt?.operationId])));
   const live=active.get(name)?.has(id)??false;
   writes||=(!live&&(task.runState==='running'||task.lastRunStatus==='running'))||
    task.nativeBinding?.writers==='unknown'||task.creationState==='creating'||task.takeover?.status==='preparing'||task.forking?.status==='preparing'||
    task.fork?.status==='preparing'||task.nativeBinding?.state==='starting'||!!task.cleanupStarted&&!task.workspaceRemoved;
   const journal=join(folder,'command-journal',sha(name+'\0'+id)+'.sqlite');
   const command=await commandEvidence(journal,active.get(name)?.get(id),rows,task.recoveryReceipt?.operationId??'');
   if(command.uncertain)uncertain++;
   if(live)running.set(JSON.stringify([name,id]),{binding:maintenanceBinding(task),receipt:command.receipt,
    held:rows.filter(row=>row.held).map(row=>row.id)});
  }
  for(const id of active.get(name)?.keys()??[])if(!ids.has(id))throw unknown();
  if(await exists(directory))for(const file of await readdir(directory)){
   if(files.has(file))continue;
   if(!/^[a-f0-9]{64}\.json$/.test(file))throw unknown();
   const orphan=await readJson(join(directory,file));
   if(orphan.version!==1||!Array.isArray(orphan.rows)||orphan.rows.length)throw unknown();
  }
 }
 for(const root of roots.desktopRoots)devices||=await devicesPending(root,'desktop');
 const evidence=queueEvidence(queues);
 const digest=sha(JSON.stringify([identities,evidence.digest]));
 return {running,scopes:scopes.size,tasks,devices,writes,continuity:sha(JSON.stringify([bindings,digest])),
  queues:{...evidence,unknown:evidence.unknown+uncertain,digest}};
}
