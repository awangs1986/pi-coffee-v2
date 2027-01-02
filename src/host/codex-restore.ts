import {restoreTaskRepositories} from './task-repository-restore.js';
import {personalConfigurationActions} from './personal-configuration-restore.js';
import {constants} from 'node:fs';
import {assertNativeHistoryCheckpoint,nativeHistorySources,type NativeHistoryCheckpoint} from './native-binding-history.js';
import {cp,mkdir,readFile,lstat,readdir,chmod,open,realpath} from 'node:fs/promises';
import {join,resolve,dirname,relative,isAbsolute} from 'node:path';
import type {CheckpointManifest} from './backup.js';
import type {Conversation,Project} from './workspaces.js';
import type {NativeRestorePreparation,NativeRestoreOptions,NativeMergeContext,RestoreAction} from './restore.js';
import {codexStore,type CodexRecoveryOptions,type CodexStoreSnapshot,type CodexRow} from './codex-recovery.js';
import {durableFile,durableJson,exists,privateDir,restoreFail,restoreParent,sha,syncDir,treeDigest} from './restore-files.js';

import {codexFormat,codexPlanFormat,projectCodexIndex,qualifiedCodexSnapshot,qualifiedRollout,type CodexPlanKind} from './codex-format.js';

interface RowChange {row:CodexRow;disposition:'insert'|'same';}
interface RowReplacement {table:string;key:string;ids:(string|number)[];before:CodexRow[];after:CodexRow[];}
interface CodexMergePlan extends Record<string,unknown> {nativeHistory?:NativeHistoryCheckpoint;schemaVersion:1;kind:CodexPlanKind;nativeHome:string;sqliteHome:string;journal:string;replacements:Record<string,RowReplacement[]>;databases:Record<string,Record<string,RowChange[]>>;databaseIdentities:Record<string,[number,number]>;createdDatabases:Record<string,{before:Record<string,CodexRow[]>;after:Record<string,CodexRow[]>}>;assertions:{path:string;digest:string;dev:number;ino:number}[];appends:{path:string;before:string;selectedBefore?:string;after:string;suffix:string;beforeSize:number;dev:number;ino:number}[];}
export async function prepareCodexRestore(o:CodexRecoveryOptions,point:{directory:string;manifest:CheckpointManifest},scope:string,taskId:string,stage:string,options?:NativeRestoreOptions):Promise<NativeRestorePreparation>{
 const history=options?.nativeHistory,format=codexFormat(o.cliVersion);if(scope!==o.scope||!format||point.manifest.adapterVersion!==(history?'pi-codex-history-v1':format.adapter))throw restoreFail('adapter_version_changed');
 const replace=options?.mode==='replace';
 const member=point.manifest.members.find(m=>m.scope===scope&&m.taskId===taskId&&(history||m.engine==='codex'));if(!member||point.manifest.members.some(m=>m.scope!==scope))throw restoreFail('checkpoint_scope_mismatch');
 const sources=history?nativeHistorySources(point.manifest.sources,'codex'):point.manifest.sources;if(new Set(sources.map(s=>s.recoveryKey)).size!==sources.length)throw restoreFail('duplicate_recovery_source');
 const source=(key:string)=>{const item=sources.find(s=>s.recoveryKey===key);if(!item||!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(item.id))throw restoreFail('source_missing');return {item,path:join(point.directory,'objects',item.id)};};
 const registry=JSON.parse(await readFile(source('registry').path,'utf8'));if(registry.schemaVersion!==1||registry.scope!==scope||registry.conversation?.id!==taskId)throw restoreFail('registry_scope_mismatch');const original:Conversation=registry.conversation;
 if(history)assertNativeHistoryCheckpoint(original,history,point.manifest);else if(original.engine!=='codex'||!original.nativeBinding?.id||original.takeoverSegments?.some(s=>s.from!=='codex'||s.to!=='codex'))throw restoreFail('unsupported_native_graph');
 const snapshot:CodexStoreSnapshot=JSON.parse(await readFile(source('codex/group-v1').path,'utf8'));if(snapshot.cliVersion!==o.cliVersion||!await qualifiedCodexSnapshot(snapshot))throw restoreFail('unsupported_native_schema');if(snapshot.nativeHome!==resolve(o.codexHome))throw restoreFail('native_home_changed');
 // An absent target is not a qualified backup source. Resolve only trusted
 // current configuration/options, compare the sealed original mapping, then
 // create private target roots; capture's snapshot operation remains strict.
 await restoreTargetRoot(resolve(o.codexHome));
 const missingPersonalConfig=o.restoreConfiguration&&!await exists(join(o.codexHome,'config.toml'));
 const targetRequest={cliVersion:o.cliVersion,home:resolve(o.codexHome),sqliteHome:o.sqliteHome??(missingPersonalConfig?snapshot.sqliteHome:undefined),environmentSqliteHome:o.environmentSqliteHome},targetRoots=await codexStore({operation:'restore-roots',...targetRequest});if(targetRoots.nativeHome!==snapshot.nativeHome||targetRoots.sqliteHome!==snapshot.sqliteHome)throw restoreFail('native_home_changed');await restoreTargetRoot(targetRoots.sqliteHome);
 const current=await codexStore({operation:'inspect-restore-target',...targetRequest});if(current.sqliteHome!==snapshot.sqliteHome)throw restoreFail('native_home_changed');
 const bindings=new Set(history?.bindings.codex??member.nativeBindings);if((history?history.history.bindings.codex:[original.nativeBinding!.id!,...original.retainedNativeIds??[]]).some(id=>!bindings.has(id)))throw restoreFail('native_binding_missing');
 const paths=await o.workspaces.recoveryPaths(original),taskTarget=original.taskRoot??paths.workspace;if(await exists(taskTarget)&&!replace)throw restoreFail('target_exists_missing_only');
 const output=join(stage,'publish');await mkdir(output,{mode:0o700});const stagedTask=join(output,'task');
 await cp(source(original.taskRoot?'task-data':'workspace').path,stagedTask,{recursive:true,errorOnExist:true,force:false,verbatimSymlinks:true});
 if(original.taskRoot){const workspace=join(stagedTask,'workspace');if(await exists(workspace)){if(await treeDigest(workspace)!==await treeDigest(source('workspace').path))throw restoreFail('workspace_material_mismatch');}else await cp(source('workspace').path,workspace,{recursive:true,errorOnExist:true,force:false,verbatimSymlinks:true});}
 await writable(stagedTask);const archive=join(stagedTask,original.taskRoot?'history':'.recovery-history',point.manifest.checkpointId);await mkdir(archive,{recursive:true,mode:0o700});
 await durableJson(join(archive,'codex-inert-execution.json'),{schemaVersion:1,automaticReplay:false,queues:(snapshot.databases['queue_1.sqlite']?.tables.queued_items??[]).filter(row=>bindings.has(String(row.thread_id))),goals:(snapshot.databases['goals_1.sqlite']?.tables.thread_goals??[]).filter(row=>bindings.has(String(row.thread_id))),memoryJobs:(snapshot.databases['memories_1.sqlite']?.tables.jobs??[]).filter(row=>row.kind==='memory_stage1'&&bindings.has(String(row.job_key))),reason:'Queued commands, active goal continuation and historical worker leases are not execution authority'});
 await durableJson(join(archive,'configuration-reconfigure.json'),{schemaVersion:1,authenticationRestored:false,reauthenticationRequired:true,reconfigurationRequired:true,resources:sources.filter(s=>s.recoveryKey==='codex/resource/config.toml').map(s=>({name:s.recoveryKey,digest:point.manifest.objects.find(x=>x.path==='objects/'+s.id)?.sha256}))});
 const live=await o.workspaces.lookup(taskId);if(replace&&(!live||live.engine!==(original.engine??'pi')||(live.nativeBinding?.id??live.id)!==(original.nativeBinding?.id??original.id)))throw restoreFail('replacement_binding_changed');if(replace){const state=await o.workspaces.list();if(state.conversations.some(task=>task.id!==taskId&&[task.nativeBinding?.id,...task.retainedNativeIds??[]].some(id=>id&&bindings.has(id))))throw restoreFail('shared_native_identity_requires_group_publication');}
 const actions:RestoreAction[]=[];const add=async(path:string,target:string,phase:'task'|'native')=>{if(!await exists(dirname(target)))await mkdir(dirname(target),{recursive:true,mode:0o700});await syncTree(path);const info=await lstat(path);const previous=await exists(target)?await lstat(target):undefined;if(previous&&!replace)throw restoreFail('native_target_conflict');actions.push({...(previous?{replace:{dev:previous.dev,ino:previous.ino,digest:await treeDigest(target)}}:{}),source:path,target,phase,digest:await treeDigest(path),dev:info.dev,ino:info.ino,parent:await restoreParent(dirname(target),phase==='native'?(within(snapshot.nativeHome,target)?snapshot.nativeHome:snapshot.sqliteHome):undefined)});};await add(stagedTask,taskTarget,'task');
 const plan:CodexMergePlan={...(history?{nativeHistory:history}:{}),schemaVersion:1,kind:format.kind,nativeHome:snapshot.nativeHome,sqliteHome:snapshot.sqliteHome,journal:join(stage,'codex-merge-journal.json'),replacements:{},databases:{},databaseIdentities:{},createdDatabases:{},assertions:[],appends:[]};
 const state=snapshot.databases['state_5.sqlite'].tables,targetState=current.databases['state_5.sqlite']?.tables??{threads:[],thread_spawn_edges:[]};
 if(!replace&&targetState.threads.some(row=>bindings.has(String(row.id))))throw restoreFail('native_row_conflict');
 let canReplaceGlobal=false;
 const take=(db:string,table:string,rows:CodexRow[],allowSame=false)=>{if(!rows.length)return;const target=current.databases[db]?.tables[table]??[];const changes=rows.map(row=>{const keys=primaryKeys(table),conflict=target.find(value=>keys.every(key=>value[key]===row[key])&&JSON.stringify(value)!==JSON.stringify(row));if(conflict&&!(replace&&selectedTables.has(table))&&!(replace&&canReplaceGlobal&&['jobs','consolidation_progress'].includes(table)))throw restoreFail('native_row_conflict');const same=target.some(value=>JSON.stringify(value)===JSON.stringify(row));if(same&&!allowSame&&!replace)throw restoreFail('native_row_conflict');return {row,disposition:same?'same' as const:'insert' as const};});(plan.databases[db]??={})[table]=changes;};
 const selected=state.threads.filter(row=>bindings.has(String(row.id)));if(selected.length!==bindings.size)throw restoreFail('native_graph_incomplete');
 take('state_5.sqlite','thread_sections',state.thread_sections.filter(row=>selected.some(t=>t.thread_section_id===row.id)),true);
 const projects=state.projects.filter(row=>selected.some(t=>t.project_id===row.id));take('state_5.sqlite','projects',projects,true);take('state_5.sqlite','project_roots',state.project_roots.filter(row=>projects.some(p=>p.id===row.project_id)),true);
 take('state_5.sqlite','threads',selected);for(const table of ['thread_dynamic_tools','thread_attachments'])take('state_5.sqlite',table,state[table].filter(row=>bindings.has(String(row.thread_id))));
 take('state_5.sqlite','thread_spawn_edges',state.thread_spawn_edges.filter(row=>bindings.has(String(row.child_thread_id))&&bindings.has(String(row.parent_thread_id))));
 for(const table of ['thread_turns','thread_items','thread_realtime_items','thread_history_projection_state'])take('thread_history_1.sqlite',table,snapshot.databases['thread_history_1.sqlite']?.tables[table].filter(row=>bindings.has(String(row.thread_id)))??[]);
 if(snapshot.cliVersion==='0.177.3'){
  for(const table of ['thread_read_receipts','guardian_review_feedback'])
   take('state_5.sqlite',table,state[table].filter(row=>bindings.has(String(row.thread_id))));
  take('state_5.sqlite','session_model_ids',state.session_model_ids.filter(row=>bindings.has(String(row.session_id))));
  const meta=snapshot.databases['turn_metadata_1.sqlite']?.tables;
  if(meta){
   const live=current.databases['turn_metadata_1.sqlite']?.tables.turns??[];
   const {turns,facts}=selectedTurnMetadata(meta,live,bindings);
   take('turn_metadata_1.sqlite','turns',turns);
   take('turn_metadata_1.sqlite','facts',facts);
  }
 }
 take('goals_1.sqlite','thread_goals',(snapshot.databases['goals_1.sqlite']?.tables.thread_goals??[]).filter(row=>bindings.has(String(row.thread_id))).map(row=>({...row,...(row.status==='active'?{status:'paused'}:{})})));
 const memory=snapshot.databases['memories_1.sqlite']?.tables;
 if(memory){
  take('memories_1.sqlite','stage1_outputs',memory.stage1_outputs.filter(row=>bindings.has(String(row.thread_id))));
  const allContextPresent=memory.stage1_outputs.every(row=>bindings.has(String(row.thread_id))||(current.databases['memories_1.sqlite']?.tables.stage1_outputs??[]).some(t=>JSON.stringify(t)===JSON.stringify(row)));
  const globalJobs=memory.jobs.filter(row=>row.kind==='memory_consolidate_global');const currentContextCovered=(current.databases['memories_1.sqlite']?.tables.stage1_outputs??[]).every(row=>bindings.has(String(row.thread_id))||memory.stage1_outputs.some(t=>JSON.stringify(t)===JSON.stringify(row)));if((globalJobs.length||memory.consolidation_progress.length||sources.some(s=>s.recoveryKey==='codex/resource/memories'))&&(!allContextPresent||!currentContextCovered||globalJobs.some(row=>row.status!=='done')))throw restoreFail('shared_memory_conflict');
  canReplaceGlobal=allContextPresent&&currentContextCovered&&globalJobs.every(row=>row.status==='done')&&(current.databases['memories_1.sqlite']?.tables.jobs??[]).filter(row=>row.kind==='memory_consolidate_global').every(row=>row.status==='done');
  take('memories_1.sqlite','jobs',memory.jobs.filter(row=>row.status==='done'&&(row.kind==='memory_stage1'&&bindings.has(String(row.job_key))&&memory.stage1_outputs.some(output=>output.thread_id===row.job_key&&output.source_updated_at===row.last_success_watermark)||row.kind==='memory_consolidate_global')).map(row=>({...row,worker_id:null,ownership_token:null,lease_until:null,retry_at:null})),true);
  take('memories_1.sqlite','consolidation_progress',memory.consolidation_progress,true);
 }
 const replaceRows=(db:string,table:string,key:string,ids:(string|number)[],after:CodexRow[])=>{const before=(current.databases[db]?.tables[table]??[]).filter(row=>ids.includes(row[key] as string|number));if(!before.length&&!after.length)return;(plan.replacements[db]??=[]).push({table,key,ids,before,after});if(plan.databases[db])delete plan.databases[db][table];};
 if(replace){
  for(const edge of targetState.thread_spawn_edges??[])if(bindings.has(String(edge.parent_thread_id))!==bindings.has(String(edge.child_thread_id)))throw restoreFail('shared_native_identity_requires_group_publication');
  for(const [db,table,key]of [['state_5.sqlite','threads','id'],['state_5.sqlite','thread_dynamic_tools','thread_id'],['state_5.sqlite','thread_attachments','thread_id'],['state_5.sqlite','thread_spawn_edges','child_thread_id'],['thread_history_1.sqlite','thread_turns','thread_id'],['thread_history_1.sqlite','thread_items','thread_id'],['thread_history_1.sqlite','thread_realtime_items','thread_id'],['thread_history_1.sqlite','thread_history_projection_state','thread_id'],['goals_1.sqlite','thread_goals','thread_id'],['goals_1.sqlite','thread_goal_continuation_deferrals','thread_id'],['memories_1.sqlite','stage1_outputs','thread_id']] as const)replaceRows(db,table,key,[...bindings],plan.databases[db]?.[table]?.map(change=>change.row)??[]);
  if(snapshot.cliVersion==='0.177.3'){
   for(const [table,key] of [['thread_read_receipts','thread_id'],['guardian_review_feedback','thread_id'],['session_model_ids','session_id']]){
    replaceRows('state_5.sqlite',table,key,[...bindings],plan.databases['state_5.sqlite']?.[table]?.map(change=>change.row)??[]);
   }
   const db='turn_metadata_1.sqlite';
   const previous=current.databases[db]?.tables.turns.filter(row=>bindings.has(String(row.rollout)))??[];
   const next=plan.databases[db]?.turns?.map(change=>change.row)??[];
   const owned=[...new Set([...previous,...next].map(row=>Number(row.id)))];
   replaceRows(db,'turns','rollout',[...bindings],next);
   if(owned.length)replaceRows(db,'facts','turn',owned,plan.databases[db]?.facts?.map(change=>change.row)??[]);
  }
  const jobs=plan.databases['memories_1.sqlite']?.jobs?.map(change=>change.row)??[];replaceRows('memories_1.sqlite','jobs','job_key',[...bindings,...(canReplaceGlobal?['global']:[])],jobs);
  if(canReplaceGlobal)replaceRows('memories_1.sqlite','consolidation_progress','singleton',[1],plan.databases['memories_1.sqlite']?.consolidation_progress?.map(change=>change.row)??[]);
 }
 // A current queue for the recovered identity must not execute after recovery.
 // Its exact preimage is retired under the same approval and SQL transaction.
 replaceRows('queue_1.sqlite','queued_items','thread_id',[...bindings],[]);
 for(const id of bindings){const native=source('codex/rollout/'+id);const target=native.item.originalPath;if(!target||!within(snapshot.nativeHome,target)||!replace&&await exists(target))throw restoreFail('native_target_conflict');const raw=await readFile(native.path,'utf8'),rows=raw.trimEnd().split('\n').map(line=>JSON.parse(line)),meta=rows[0];if(meta.type!=='session_meta'||meta.payload?.id!==id||!qualifiedRollout(o.cliVersion,meta.payload.cli_version)||!await o.workspaces.recoveryOwnsNativeCwd(meta.payload.cwd))throw restoreFail('unsupported_native_schema');for(const parent of [meta.payload.forked_from_id,meta.payload.parent_thread_id,meta.payload.history_base?.thread_id])if(parent!==undefined&&!bindings.has(parent))throw restoreFail('native_graph_incomplete');const copy=join(output,'native-'+id);await durableFile(copy,raw);await add(copy,target,'native');}
 for(const item of sources.filter(s=>s.recoveryKey.startsWith('codex/resource/'))){const name=item.recoveryKey.slice('codex/resource/'.length),material=join(point.directory,'objects',item.id),target=join(snapshot.nativeHome,name);if(!within(snapshot.nativeHome,target))throw restoreFail('unsafe_target');if(['config.toml','auth.json'].includes(name))continue;
  if(['session_index.jsonl','history.jsonl'].includes(name)){
   const lines=projectCodexIndex(await readFile(material,'utf8'),bindings);
   if(lines===undefined)throw restoreFail('unsupported_native_schema');
   if(!await exists(target)){
    const complete=join(output,'index-'+name);
    await durableFile(complete,lines);
    await add(complete,target,'native');
    continue;
   }
   const before=await readFile(target,'utf8');
   // Only the safety cut may be scoped. Preflight and publication still
   // bind every byte of the current file, including unselected neighbors.
   const selected=projectCodexIndex(before,bindings);
   if(selected===undefined)throw restoreFail('unsupported_native_schema');
   if(!replace&&selected)throw restoreFail('native_index_conflict');
   const suffix=(before&&!before.endsWith('\n')?'\n':'')+lines;
   const action=actions.find(a=>a.target===target),info=action??await lstat(target);
   plan.appends.push({path:target,before:sha(before),...(replace?{selectedBefore:sha(selected)}:{}),
    after:sha(before+suffix),suffix,beforeSize:Buffer.byteLength(before),dev:info.dev,ino:info.ino});
   continue;
  }
  if(!['memories','skills','prompts','AGENTS.md'].includes(name))throw restoreFail('unknown_recovery_source');
  await mergeFiles(material,target,output,actions,plan,add,replace&&name==='memories');
 }
 for(const db of new Set([...Object.keys(plan.databases),...Object.keys(plan.replacements)])){const target=join(snapshot.sqliteHome,db);if(await exists(target)){const info=await lstat(target);plan.databaseIdentities[db]=[info.dev,info.ino];}else{const staged=join(output,'db-'+db);await codexStore({operation:'initialize',cliVersion:o.cliVersion,path:staged,name:db});await add(staged,target,'native');actions.at(-1)!.nativeContinuation={kind:format.continuation,resource:db};const info=await lstat(staged);plan.databaseIdentities[db]=[info.dev,info.ino];const image=await codexStore<{before:Record<string,CodexRow[]>;after:Record<string,CodexRow[]>}>({operation:'created-postimage',plan,name:db,path:staged});plan.createdDatabases[db]={before:image.before,after:image.after};}}
 if(o.restoreConfiguration)actions.push(...await personalConfigurationActions({root:snapshot.nativeHome,prefix:'codex/resource/',sources:sources.filter(source=>['codex/resource/config.toml','codex/resource/auth.json'].includes(source.recoveryKey)),directory:point.directory,stage:output}));
 const conversation:Conversation={...await restoreTaskRepositories(o.workspaces,original,stagedTask),id:taskId,engine:original.engine??'pi',cwd:paths.workspace,...(original.taskRoot?{taskRoot:original.taskRoot}:{}),workspaceKind:original.workspaceKind??'project',branch:original.branch,archived:original.archived,createdAt:original.createdAt,nativeBinding:{state:'bound',id:original.nativeBinding?.id??original.id,writers:'idle'},retainedNativeIds:original.retainedNativeIds,retainedNativeBindings:original.retainedNativeBindings,retiredOperationIds:original.retiredOperationIds,takeoverSegments:original.takeoverSegments,...(original.projectId?{projectId:original.projectId}:{}),runState:'interrupted',lastRunStatus:'interrupted',creationState:'ready',...(original.startSha?{startSha:original.startSha}:{}),...(original.fork?.status==='completed'?{fork:original.fork}:{})};
 let project:Project|undefined;if(original.projectId){project=(await o.workspaces.list()).projects.find(p=>p.id===original.projectId);if(!project){if(registry.project?.id!==original.projectId)throw restoreFail('project_missing');const old:Project=registry.project;project={id:old.id,name:old.name,path:'',branch:old.branch,...(old.forge?{forge:old.forge}:{})};}}
 return {conversation,project,actions,nativeBindings:[...bindings].sort(),nativeMerge:plan,warnings:['Codex '+o.cliVersion+' exact schema; original IDs and bytes, missing original targets only','Current shared native store is merged by selected rows; unrelated rows and global sequence numbers are preserved','Historical native queues and worker leases are inert; active goals restore paused','Shared memory requires complete approved references and absent or identical target aggregates',o.restoreConfiguration?'Missing configuration and credentials restored; existing files retained. Reauthenticate expired credentials before a new prompt':'Historical provider credentials and configuration are not activated; explicit authentication and a new prompt are required']};
}
/** Only a database created by this approved plan can advance beyond its empty
 * staged bytes. The helper checks its durable SQL intent and full logical image. */
export async function verifyCodexActionContinuation(value:Record<string,unknown>,action:RestoreAction,context:NativeMergeContext){
 const plan=value as CodexMergePlan,descriptor=action.nativeContinuation;if(!codexPlanFormat(plan.kind)||plan.schemaVersion!==1||!descriptor||descriptor.kind!==codexPlanFormat(plan.kind)!.continuation||action.phase!=='native'||action.replace||action.reuse||action.sharedNative)return false;
 const name=descriptor.resource,identity=plan.databaseIdentities[name];if(!plan.createdDatabases?.[name]||action.target!==join(plan.sqliteHome,name)||!identity||identity[0]!==action.dev||identity[1]!==action.ino)return false;
 context.assertValid();await codexStore({operation:'verify-created',plan,name,operationId:context.operationId,digest:context.digest},{publicationFd:context.publicationFd});context.assertValid();return true;
}
export async function preflightCodexMerge(value:Record<string,unknown>,context:NativeMergeContext&{sourceOverrides:Record<string,string>}){const plan=value as CodexMergePlan;if(!codexPlanFormat(plan.kind)||plan.schemaVersion!==1)throw restoreFail('native_merge_unknown');context.assertValid();for(const item of plan.assertions){const info=await lstat(item.path);if(info.isSymbolicLink()||info.dev!==item.dev||info.ino!==item.ino||await treeDigest(item.path)!==item.digest)throw restoreFail('shared_resource_changed');}for(const append of plan.appends){const info=await lstat(append.path);if(info.isSymbolicLink()||info.dev!==append.dev||info.ino!==append.ino)throw restoreFail('native_index_changed');const current=await readFile(append.path);if(sha(current)===append.after)continue;const suffix=Buffer.from(append.suffix);if(current.length<append.beforeSize||sha(current.subarray(0,append.beforeSize))!==append.before||current.length-append.beforeSize>suffix.length||!current.subarray(append.beforeSize).equals(suffix.subarray(0,current.length-append.beforeSize)))throw restoreFail('native_index_changed');}await codexStore({operation:'preflight',plan,operationId:context.operationId,digest:context.digest,sourceOverrides:context.sourceOverrides},{publicationFd:context.publicationFd});context.assertValid();}
export async function publishCodexMerge(value:Record<string,unknown>,context:NativeMergeContext,onDatabaseCommit?:(name:string)=>Promise<void>){const plan=value as CodexMergePlan;if(!codexPlanFormat(plan.kind)||plan.schemaVersion!==1)throw restoreFail('native_merge_unknown');context.assertValid();for(const item of plan.assertions){const info=await lstat(item.path);if(info.dev!==item.dev||info.ino!==item.ino||await treeDigest(item.path)!==item.digest)throw restoreFail('shared_resource_changed');}
 await codexStore({operation:'merge',plan,operationId:context.operationId,digest:context.digest},{publicationFd:context.publicationFd,onDatabaseCommit});context.assertValid();
 for(const append of plan.appends){context.assertValid();const info=await lstat(append.path);if(info.isSymbolicLink()||info.dev!==append.dev||info.ino!==append.ino)throw restoreFail('native_index_changed');const current=await readFile(append.path);if(sha(current)===append.after)continue;const suffix=Buffer.from(append.suffix);if(current.length<append.beforeSize||sha(current.subarray(0,append.beforeSize))!==append.before||current.length-append.beforeSize>suffix.length||!current.subarray(append.beforeSize).equals(suffix.subarray(0,current.length-append.beforeSize)))throw restoreFail('native_index_changed');const remainder=suffix.subarray(current.length-append.beforeSize);const file=await open(append.path,constants.O_WRONLY|constants.O_APPEND|constants.O_NOFOLLOW);try{const actual=await file.stat();if(actual.dev!==append.dev||actual.ino!==append.ino)throw restoreFail('native_index_changed');await file.writeFile(remainder);await file.sync();}finally{await file.close();}await syncDir(dirname(append.path));}
}
/** turns.id is a local SQLite rowid, not the native turn_id. An unrelated
 * writer on a replacement disk can already own that number. Reserve new
 * numbers in whole-snapshot order so two members of one cut cannot collide. */
function selectedTurnMetadata(meta:Record<string,CodexRow[]>,live:CodexRow[],bindings:Set<string>){
 const occupied=new Map<unknown,CodexRow>();
 let high=0;
 for(const row of [...live,...meta.turns]){
  if(typeof row.id!=='number'||!Number.isSafeInteger(row.id))throw restoreFail('unsupported_native_schema');
  high=Math.max(high,row.id);
 }
 for(const row of live)occupied.set(row.id,row);
 const remap=new Map<unknown,unknown>();
 const turns:CodexRow[]=[];
 for(const row of meta.turns){
  const prior=occupied.get(row.id);
  const id=prior&&prior.rollout!==row.rollout?++high:row.id;
  if(!Number.isSafeInteger(id))throw restoreFail('native_row_conflict');
  if(!bindings.has(String(row.rollout)))continue;
  remap.set(row.id,id);
  turns.push({...row,id});
 }
 const facts=meta.facts.filter(row=>remap.has(row.turn)).map(row=>({...row,turn:remap.get(row.turn)}));
 return {turns,facts};
}

async function restoreTargetRoot(path:string){
 if(!await exists(path)){let parent=dirname(path);while(!await exists(parent)){const next=dirname(parent);if(next===parent)throw restoreFail('unsafe_directory');parent=next;}const info=await lstat(parent);if(!info.isDirectory()||info.isSymbolicLink()||info.uid!==process.getuid?.()||await realpath(parent)!==resolve(parent))throw restoreFail('unsafe_directory');}
 await privateDir(path,true);
}
function within(root:string,path:string){const rel=relative(root,resolve(path));return !rel.startsWith('..')&&!isAbsolute(rel);}
async function writable(path:string):Promise<void>{const info=await lstat(path);if(info.isSymbolicLink())return;await chmod(path,info.isDirectory()?0o700:(info.mode&0o111)?0o700:0o600);if(info.isDirectory())for(const name of await readdir(path))await writable(join(path,name));}
async function syncTree(path:string):Promise<void>{const info=await lstat(path);if(info.isSymbolicLink())return;if(info.isDirectory()){for(const name of await readdir(path))await syncTree(join(path,name));await syncDir(path);}else{const h=await open(path,'r');try{await h.sync();}finally{await h.close();}}}
async function mergeFiles(source:string,target:string,output:string,actions:RestoreAction[],plan:CodexMergePlan,add:(source:string,target:string,phase:'native')=>Promise<void>,replace=false):Promise<void>{const info=await lstat(source);if(info.isSymbolicLink())throw restoreFail('shared_resource_link');if(info.isDirectory()){if(!await exists(target))await mkdir(target,{recursive:true,mode:0o700});await restoreParent(target,plan.nativeHome);for(const name of await readdir(source))await mergeFiles(join(source,name),join(target,name),output,actions,plan,add,replace);return;}if(await exists(target)){const current=await lstat(target);if(current.isSymbolicLink())throw restoreFail('shared_memory_conflict');if(await treeDigest(target)!==await treeDigest(source)){if(!replace)throw restoreFail('shared_memory_conflict');const copy=join(output,'resource-'+sha(target));await durableFile(copy,await readFile(source));await add(copy,target,'native');return;}plan.assertions.push({path:target,digest:await treeDigest(target),dev:current.dev,ino:current.ino});}else{const copy=join(output,'resource-'+sha(target));await durableFile(copy,await readFile(source));await add(copy,target,'native');}}

const selectedTables=new Set(['thread_read_receipts','guardian_review_feedback','session_model_ids','turns','facts','threads','thread_dynamic_tools','thread_attachments','thread_spawn_edges','thread_turns','thread_items','thread_realtime_items','thread_history_projection_state','thread_goals','stage1_outputs']);
function primaryKeys(table:string):string[]{return ({thread_read_receipts:['thread_id'],guardian_review_feedback:['id'],session_model_ids:['session_id','kind','external_key'],turns:['id'],facts:['turn','ordinal','fact_index'],threads:['id'],thread_sections:['id'],projects:['id'],project_roots:['project_id','position'],thread_dynamic_tools:['thread_id','position'],thread_attachments:['id'],thread_spawn_edges:['child_thread_id'],thread_turns:['thread_id','turn_id'],thread_items:['thread_id','turn_id','item_id'],thread_realtime_items:['thread_id','item_id'],thread_history_projection_state:['thread_id'],thread_goals:['thread_id'],jobs:['kind','job_key'],stage1_outputs:['thread_id'],consolidation_progress:['singleton']} as Record<string,string[]>)[table]??[];}
function rowsDigest(rows:CodexRow[]){return sha(JSON.stringify(rows.map(row=>Object.fromEntries(Object.entries(row).sort(([a],[b])=>a.localeCompare(b)))).map(row=>JSON.stringify(row)).sort()));}
export async function validateCodexReplacementSafety(value:Record<string,unknown>,context:{directory:string;manifest:CheckpointManifest;currentRegistry:Conversation|undefined;scope:string;taskId:string}){const plan=value as CodexMergePlan;if(!codexPlanFormat(plan.kind))throw restoreFail('replacement_safety_invalid');if(plan.nativeHistory){const source=context.manifest.sources.find(source=>source.recoveryKey==='native-history/engine-bindings-v1');if(!source||!context.currentRegistry)throw restoreFail('replacement_safety_incomplete');const history:NativeHistoryCheckpoint=JSON.parse(await readFile(join(context.directory,'objects',source.id),'utf8'));assertNativeHistoryCheckpoint(context.currentRegistry,history,context.manifest);if(plan.nativeHistory.history.current.engine!==history.history.current.engine||plan.nativeHistory.history.current.id!==history.history.current.id||plan.nativeHistory.bindings.codex.some(id=>!history.bindings.codex.includes(id)))throw restoreFail('replacement_safety_changed');}else if(context.currentRegistry?.engine!=='codex')throw restoreFail('replacement_safety_invalid');const resource=context.manifest.sources.find(source=>source.recoveryKey==='codex/group-v1');if(!resource)throw restoreFail('replacement_safety_incomplete');const saved:CodexStoreSnapshot=JSON.parse(await readFile(join(context.directory,'objects',resource.id),'utf8'));if(codexFormat(saved.cliVersion)?.kind!==plan.kind||!await qualifiedCodexSnapshot(saved)||saved.nativeHome!==plan.nativeHome||saved.sqliteHome!==plan.sqliteHome)throw restoreFail('replacement_safety_changed');for(const [db,groups]of Object.entries(plan.replacements))for(const group of groups){const rows=(saved.databases[db]?.tables[group.table]??[]).filter(row=>group.ids.includes(row[group.key] as string|number));if(rowsDigest(rows)!==rowsDigest(group.before))throw restoreFail('replacement_safety_changed');}
 for(const append of plan.appends){
  const source=context.manifest.sources.find(source=>source.originalPath===append.path);
  if(!source)throw restoreFail('replacement_safety_changed');
  const digest=sha(await readFile(join(context.directory,'objects',source.id)));
  // Older full-file checkpoints remain valid when their exact digest matches.
  if(digest!==append.before&&digest!==append.selectedBefore)throw restoreFail('replacement_safety_changed');
 }
}
