import type {DestinationContext,RestoreDestination} from './trusted-source-authority.js';
import {prepareCodexRestore,publishCodexMerge,verifyCodexActionContinuation,preflightCodexMerge,validateCodexReplacementSafety} from './codex-restore.js';
import type {CheckpointManifest} from './backup.js';
import type {NativeRestoreOptions,NativeMergeContext,RestoreAction} from './restore.js';
import {spawn} from 'node:child_process';
import {readFile,readdir,lstat,realpath} from 'node:fs/promises';
import {join,resolve,relative,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {BackupError,WriterAdmissionFence,type CaptureLease,type NativeRecoveryAdapter,type NativeRecoveryGroup,type RecoverySource} from './backup.js';
import type {Workspaces,Conversation} from './workspaces.js';
import {assertNativeBindingHistory,type NativeBindingHistory} from './native-binding-history.js';
import {sha,treeDigest} from './restore-files.js';

import {codexFormat,qualifiedRollout,type CodexVersion} from './codex-format.js';

export type CodexRow=Record<string,unknown>;
export interface CodexStoreSnapshot {schemaVersion:1;cliVersion:CodexVersion;nativeHome:string;sqliteHome:string;databases:Record<string,{schema:Record<string,string>;migrations:unknown[];userVersion?:number;tables:Record<string,CodexRow[]>}>;}
export interface CodexRecoveryOptions {scope:string;workspaces:Workspaces;codexHome:string;restoreConfiguration?:boolean;sqliteHome?:string;environmentSqliteHome?:string;cliVersion:string;nativeArgs?:readonly string[];fence:WriterAdmissionFence;destination?:RestoreDestination;sourceCustody:()=>Promise<{known:boolean;reason?:string}>;onDatabaseCommit?:(name:string)=>Promise<void>;}
export function codexStore<T=CodexStoreSnapshot>(request:unknown,transport?:{publicationFd?:number;onDatabaseCommit?:(name:string)=>Promise<void>}):Promise<T>{return new Promise((ok,fail)=>{
 const child=spawn('/usr/bin/python3',[fileURLToPath(new URL('./codex-store.py',import.meta.url)),String(process.pid)],{stdio:['pipe','pipe','pipe',transport?.publicationFd??'ignore'],env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8',PYTHONNOUSERSITE:'1'}});let pending='',error='',bytes=0,result:T|undefined,refused=false;
 const timer=setTimeout(()=>{refused=true;child.kill('SIGKILL');},20000);child.stderr!.on('data',chunk=>{if(error.length<4096)error+=String(chunk);});
 child.stdout!.on('data',chunk=>{bytes+=chunk.length;if(bytes>65*1024*1024){refused=true;child.kill('SIGKILL');return;}pending+=String(chunk);let newline;while((newline=pending.indexOf('\n'))>=0){const line=pending.slice(0,newline);pending=pending.slice(newline+1);try{const value=JSON.parse(line);if(value.event==='committed'){void Promise.resolve(transport?.onDatabaseCommit?.(String(value.database))).then(()=>child.stdin!.write('continue\n'),()=>{refused=true;child.kill('SIGKILL');});}else result=value;}catch{refused=true;child.kill('SIGKILL');}}});
 child.once('error',()=>{clearTimeout(timer);fail(new BackupError('native_store_refused','Native Codex store refused'));});child.once('close',code=>{clearTimeout(timer);if(code===0&&!refused&&result)ok(result);else{const value=error.trim();fail(new BackupError(/^[a-z_]{1,64}$/.test(value)?value:'native_store_refused','Native Codex store refused'));}});child.stdin!.on('error',()=>undefined);child.stdin!.write(JSON.stringify(request)+'\n');
});}
// Scope the logical SQLite read to the exact writer cut. Per-member native
// ownership and lineage checks still run. A different lease cannot reuse it.
const snapshots=new WeakMap<CaptureLease,Map<string,Promise<{snapshot:CodexStoreSnapshot;bytes:Buffer}>>>();
function readSnapshot(lease:CaptureLease,o:CodexRecoveryOptions){
 const request={operation:'snapshot',cliVersion:o.cliVersion,home:resolve(o.codexHome),sqliteHome:o.sqliteHome,environmentSqliteHome:o.environmentSqliteHome};
 const key=JSON.stringify(request);
 let cut=snapshots.get(lease);
 if(!cut){cut=new Map();snapshots.set(lease,cut);}
 let result=cut.get(key);
 if(!result){
  result=codexStore(request).then(snapshot=>({snapshot,bytes:Buffer.from(JSON.stringify(snapshot))}));
  cut.set(key,result);
 }
 return result;
}

export class CodexNativeRecoveryAdapter implements NativeRecoveryAdapter {
 get version(){return codexFormat(this.options.cliVersion)?.adapter??'codex-unqualified';}
 constructor(readonly options:CodexRecoveryOptions){}
 async prepareRestore(point:{directory:string;manifest:CheckpointManifest},scope:string,taskId:string,stage:string,options?:NativeRestoreOptions){if(this.options.destination&&(!options?.destination||options.destination.scope!==scope))throw new BackupError('writers_unknown','Restore destination context required');if(!this.options.destination)await this.custody();const lease=this.options.destination?await this.options.destination.lease(options!.destination!):await this.options.fence.lease();try{const result=await prepareCodexRestore(this.options,point,scope,taskId,stage,options);lease.assertValid();return result;}finally{lease.release();}}
 async validateReplacementSafety(plan:Record<string,unknown>,context:{directory:string;manifest:CheckpointManifest;currentRegistry:Conversation|undefined;scope:string;taskId:string}){return validateCodexReplacementSafety(plan,context);}
 async verifyNativeActionContinuation(plan:Record<string,unknown>,action:RestoreAction,context:NativeMergeContext){if(this.options.destination)this.options.destination.assertLease(context.lease!);else await this.custody();return verifyCodexActionContinuation(plan,action,context);}
 async preflightNativeMerge(plan:Record<string,unknown>,context:NativeMergeContext&{sourceOverrides:Record<string,string>}){if(this.options.destination)this.options.destination.assertLease(context.lease!);else await this.custody();return preflightCodexMerge(plan,context);}
 async publishNativeMerge(plan:Record<string,unknown>,context:NativeMergeContext){if(this.options.destination)this.options.destination.assertLease(context.lease!);else await this.custody();return publishCodexMerge(plan,context,this.options.onDatabaseCommit);}
 async restoreLease(context?:DestinationContext){if(this.options.destination){if(!context)throw new BackupError('writers_unknown','Restore destination context required');return this.options.destination.lease(context);}await this.custody();return this.options.fence.publicationLease();}
 private async custody(){const proof=await this.options.sourceCustody();if(!proof.known)throw new BackupError('writers_unknown','Native source custody unknown');}
 async bindingInventory(scope:string){if(scope!==this.options.scope)throw new BackupError('closure_incomplete','Native source scope mismatch');await this.custody();const roots=await codexStore({operation:'roots',cliVersion:this.options.cliVersion,home:resolve(this.options.codexHome),sqliteHome:this.options.sqliteHome,environmentSqliteHome:this.options.environmentSqliteHome}),ids:string[]=[];for(const path of await discoverRollouts(roots.nativeHome)){const row=JSON.parse((await readFile(path,'utf8')).split('\n')[0]);if(row.type!=='session_meta'||typeof row.payload?.id!=='string'||!qualifiedRollout(this.options.cliVersion,row.payload.cli_version))throw new BackupError('closure_incomplete','Unknown Codex graph');if(await this.options.workspaces.recoveryOwnsNativeCwd(row.payload.cwd))ids.push(row.payload.id);}if(new Set(ids).size!==ids.length)throw new BackupError('closure_incomplete','Duplicate native identity');return ids;}
 async resolve(scope:string,taskId:string){return this.resolveHistory(scope,taskId);}
 async resolveHistory(scope:string,taskId:string,history?:NativeBindingHistory):Promise<NativeRecoveryGroup&{materialize:(lease:CaptureLease)=>Promise<NativeRecoveryGroup>}>{
  const o=this.options;if(scope!==o.scope)throw new BackupError('closure_incomplete','Native source scope mismatch');await this.custody();
  assertNativeArgs(o.nativeArgs??[]);if(!codexFormat(o.cliVersion))throw new BackupError('native_version_unqualified','Native Codex version is not qualified');const task=await o.workspaces.lookup(taskId);if(!task||!history&&(task.engine!=='codex'||!task.nativeBinding?.id))throw new BackupError('closure_incomplete','Codex task binding unavailable');if(history)assertNativeBindingHistory(task,history);assertTask(task,Boolean(history));
  const roots=await codexStore({operation:'roots',cliVersion:o.cliVersion,home:resolve(o.codexHome),sqliteHome:o.sqliteHome,environmentSqliteHome:o.environmentSqliteHome}),groupId='codex-'+sha(roots.nativeHome+'\0'+roots.sqliteHome).slice(0,32),identity=JSON.stringify(task);
  const validate=async()=>{await this.custody();const current=await o.workspaces.lookup(taskId);if(!current||JSON.stringify(current)!==identity)throw new BackupError('capture_revoked','Task binding changed');if(history)assertNativeBindingHistory(current,history);assertTask(current,Boolean(history));};
  return {adapterVersion:this.version,groupId,fence:o.fence,members:[{scope,taskId,engine:'codex',adapterVersion:this.version,nativeBindings:history?history.bindings.codex:[task.nativeBinding!.id!]}],sources:[],validate,materialize:async lease=>{lease.assertValid();await validate();const result=await this.materialize(scope,task,lease,history);if(result.groupId!==groupId)throw new BackupError('capture_revoked','Native roots changed before capture');return result;}};
 }
 private async materialize(scope:string,task:Conversation,lease:CaptureLease,history?:NativeBindingHistory):Promise<NativeRecoveryGroup>{
  const o=this.options,taskId=task.id;await o.workspaces.file(taskId,'');lease.assertValid();
  const {snapshot,bytes}=await readSnapshot(lease,o);lease.assertValid();let sources:RecoverySource[];let fingerprint:string;
   const rollouts=await discoverRollouts(snapshot.nativeHome),byId=new Map<string,{path:string;meta:Record<string,any>}>();
   for(const path of rollouts){const raw=await readFile(path,'utf8'),row=JSON.parse(raw.split('\n')[0]);if(row.type!=='session_meta'||typeof row.payload?.id!=='string'||byId.has(row.payload.id))throw new BackupError('closure_incomplete','Unknown Codex graph');byId.set(row.payload.id,{path,meta:row.payload});}
   const required=new Set(history?history.bindings.codex:[task.nativeBinding!.id!,...task.retainedNativeIds??[],...task.takeoverSegments?.flatMap(s=>s.nativeId?[s.nativeId]:[])??[]]),selected=new Set<string>(),pending=[...required],visiting=new Set<string>();
   const visit=async(id:string)=>{if(visiting.has(id))throw new BackupError('closure_incomplete','Native lineage cycle');if(selected.has(id))return;const item=byId.get(id);if(!item||!qualifiedRollout(o.cliVersion,item.meta.cli_version)||!await o.workspaces.recoveryOwnsNativeCwd(item.meta.cwd))throw new BackupError('closure_incomplete','Required native binding missing');visiting.add(id);
    for(const parent of [item.meta.forked_from_id,item.meta.parent_thread_id,item.meta.history_base?.thread_id])if(parent!==undefined){if(typeof parent!=='string')throw new BackupError('closure_incomplete','Unknown native lineage');await visit(parent);}visiting.delete(id);selected.add(id);};for(const id of pending)await visit(id);
   const state=snapshot.databases['state_5.sqlite'].tables;for(const id of selected)if(!state.threads.some(row=>row.id===id&&row.rollout_path===byId.get(id)!.path))throw new BackupError('closure_incomplete','Native index binding missing');
   for(const edge of state.thread_spawn_edges??[])if(selected.has(String(edge.parent_thread_id))!==selected.has(String(edge.child_thread_id)))throw new BackupError('closure_incomplete','Native spawn dependency outside task');
   if((state.thread_attachments??[]).some(row=>selected.has(String(row.thread_id))))throw new BackupError('closure_incomplete','Attachment resource mapping is not qualified');
   const all=await o.workspaces.list(),ownedIds=new Set<string>();for(const owner of all.conversations){const candidates=[...(owner.engine==='codex'&&owner.nativeBinding?.id?[owner.nativeBinding.id]:[]),...owner.retainedNativeIds??[],...owner.retainedNativeBindings?.filter(binding=>binding.engine==='codex').map(binding=>binding.nativeId)??[],...owner.takeoverSegments?.filter(segment=>segment.from==='codex').flatMap(segment=>segment.nativeId?[segment.nativeId]:[])??[]];for(const id of candidates){const native=byId.get(id);if(native&&typeof native.meta.cwd==='string'&&await o.workspaces.recoveryOwnsNativeCwd(native.meta.cwd)&&state.threads.some(row=>row.id===id&&row.rollout_path===native.path))ownedIds.add(id);}}if((snapshot.databases['memories_1.sqlite']?.tables.stage1_outputs??[]).some(row=>!ownedIds.has(String(row.thread_id))))throw new BackupError('closure_incomplete','Shared memory has an unmapped native owner');const project=all.projects.find(p=>p.id===task.projectId);
   sources=[{id:'registry',recoveryKey:'registry',role:'registry',data:Buffer.from(JSON.stringify({schemaVersion:1,scope,conversation:task,project}))},{id:'workspace',recoveryKey:'workspace',role:'workspace',path:task.cwd},{id:'task-data',recoveryKey:'task-data',role:'task-data',path:task.taskRoot??task.cwd},{id:'codex-group',recoveryKey:'codex/group-v1',role:'native',data:bytes}];
   for(const id of selected)sources.push({id:'codex-'+sha(id).slice(0,24),recoveryKey:'codex/rollout/'+id,role:'native',path:byId.get(id)!.path});
   for(const name of ['session_index.jsonl','history.jsonl','memories','skills','prompts','AGENTS.md','config.toml',...(o.restoreConfiguration?['auth.json']:[])])if(await present(join(snapshot.nativeHome,name)))sources.push({id:'codex-resource-'+sha(name).slice(0,16),recoveryKey:'codex/resource/'+name,role:'native',path:join(snapshot.nativeHome,name)});
   fingerprint=await sourceFingerprint(snapshot.nativeHome,snapshot.sqliteHome);lease.assertValid();
   const bindings=[...selected].sort(),identity=JSON.stringify(task);
   return {adapterVersion:this.version,groupId:'codex-'+sha(snapshot.nativeHome+'\0'+snapshot.sqliteHome).slice(0,32),fence:o.fence,members:[{scope,taskId,engine:'codex',adapterVersion:this.version,nativeBindings:bindings}],sources,validate:async()=>{await this.custody();const current=await o.workspaces.lookup(taskId);if(!current||JSON.stringify(current)!==identity)throw new BackupError('capture_revoked','Task binding changed');if(history)assertNativeBindingHistory(current,history);assertTask(current,Boolean(history));if(await sourceFingerprint(snapshot.nativeHome,snapshot.sqliteHome)!==fingerprint)throw new BackupError('capture_revoked','Native shared source changed');}};
 }
}
async function present(path:string){return lstat(path).then(()=>true,(e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return false;throw e;});}
async function discoverRollouts(home:string){const paths:string[]=[];let budget=20000;const visit=async(path:string,depth:number)=>{if(!await present(path))return;for(const item of await readdir(path,{withFileTypes:true})){if(--budget<0)throw new BackupError('resource_limit','Native discovery exceeded');const child=join(path,item.name);if(item.isSymbolicLink())throw new BackupError('unsafe_source','Native link refused');if(item.isDirectory()&&depth)await visit(child,depth-1);else if(item.isFile()){if(!item.name.endsWith('.jsonl'))throw new BackupError('closure_incomplete','Unknown native rollout representation');if(await realpath(child)!==resolve(child))throw new BackupError('unsafe_source','Native path changed');paths.push(child);}}};await visit(join(home,'sessions'),4);await visit(join(home,'archived_sessions'),4);return paths;}
async function sourceFingerprint(home:string,sqlite:string){return sha(JSON.stringify([await treeDigest(home),sqlite===home?null:await treeDigest(sqlite)]));}
function assertTask(task:Conversation,history=false){if(task.cleanupStarted||task.workspaceRemoved||task.creationState==='creating'||task.creationState==='failed'||task.nativeBinding?.state==='starting'||task.nativeBinding?.state==='prepared'||task.takeover?.status==='preparing'||task.fork?.status==='preparing')throw new BackupError('writers_active','Task lifecycle changing');if(!history&&task.takeoverSegments?.some(s=>s.from!=='codex'||s.to!=='codex'))throw new BackupError('closure_incomplete','Historical engine requires its adapter');}

function assertNativeArgs(args:readonly string[]){for(let index=0;index<args.length;index++){const arg=args[index];if(arg==='-c'||arg==='--config'||arg.startsWith('--config=')){const value=arg.startsWith('--config=')?arg.slice(9):args[++index];const key=value?.split('=',1)[0];if(!key||!['model','model_provider','model_reasoning_effort','service_tier'].includes(key)&&!/^model_providers\.[A-Za-z0-9_-]+\.(base_url|env_key|requires_openai_auth|supports_websockets)$/.test(key))throw new BackupError('external_native_resource','Native config override needs a recovery mapping');}else throw new BackupError('external_native_resource','Native arguments need a recovery mapping');}}
