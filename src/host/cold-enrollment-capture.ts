import {mkdir,lstat} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {BackupCoordinator,WriterAdmissionFence,type CaptureLease,type NativeRecoveryAdapter,type NativeRecoveryGroup} from './backup.js';
import {Workspaces} from './workspaces.js';
import {PiNativeRecoveryAdapter} from './pi-recovery.js';
import type {CodexVersion} from './codex-format.js';
import {CodexNativeRecoveryAdapter,codexStore} from './codex-recovery.js';
import {CombinedNativeRecoveryAdapter} from './combined-recovery.js';
import {GroupedRecoveryAdapter} from './grouped-recovery.js';
import {readonlyBlockExportIdentity} from './cold-enrollment.js';
import {isLegacyColdCut,legacyColdCutGroupId} from './legacy-cold-cut.js';
import {restoreFail} from './restore-files.js';

export interface FrozenLegacyScope {scope:string;workspacesRoot:string;chatRoot:string;taskRoot?:string;pi?:{sessionDir:string;agentDir:string};codex?:{home:string;sqliteHome?:string;environmentSqliteHome?:string;cliVersion:CodexVersion;nativeArgs?:string[]};}
/** Source UID sees the OS-frozen legacy files at their ORIGINAL absolute native
 * paths in its explicit read-only export mount namespace/idmapped view. Its new
 * backing roots and private authority staging remain separate writable mounts.
 * No mutable legacy path receives an ownership marker or a provenance receipt. */
export interface FrozenLegacyCaptureOptions {root:string;scopes:FrozenLegacyScope[];lease:CaptureLease;maxBytes?:number;maxFiles?:number;captureTimeoutMs?:number;}
export async function captureReadonlyLegacyGroup(options:FrozenLegacyCaptureOptions){
 if(!isLegacyColdCut(options.lease)||!options.scopes.length||new Set(options.scopes.map(scope=>scope.scope)).size!==options.scopes.length)throw restoreFail('legacy_exclusive_cut_unavailable');const groupId=legacyColdCutGroupId(options.lease);if(!groupId)throw restoreFail('legacy_exclusive_cut_unavailable');const identities=new Map<string,string>();
 const readonly=async(path:string)=>{options.lease.assertValid();const stat=await lstat(path),directory=stat.isDirectory()?path:dirname(path),identity=JSON.stringify(await readonlyBlockExportIdentity(directory)),previous=identities.get(directory);if(previous&&previous!==identity)throw restoreFail('legacy_export_changed');identities.set(directory,identity);};
 const assertInputs=async()=>{options.lease.assertValid();for(const [path,identity]of identities)if(JSON.stringify(await readonlyBlockExportIdentity(path))!==identity)throw restoreFail('legacy_export_changed');options.lease.assertValid();};
 const fence=new class extends WriterAdmissionFence {constructor(){super({writerClasses:[],uncoveredWriters:[]});}override async lease(){options.lease.assertValid();return {epoch:options.lease.epoch,signal:options.lease.signal,assertValid:()=>options.lease.assertValid(),release(){}};}}(),stores=new Map<string,Workspaces>(),adapters=new Map<string,NativeRecoveryAdapter>();
 for(const scope of options.scopes){for(const path of [scope.workspacesRoot,scope.chatRoot,...scope.taskRoot?[scope.taskRoot]:[]])await readonly(path);const store=new Workspaces(scope.workspacesRoot,{chatRoot:scope.chatRoot,taskRoot:scope.taskRoot,deferStartupReconciliation:()=>true});stores.set(scope.scope,store);if(scope.pi){await readonly(scope.pi.sessionDir);await readonly(scope.pi.agentDir);}if(scope.codex){const roots=await codexStore({operation:'roots',cliVersion:scope.codex.cliVersion,home:scope.codex.home,sqliteHome:scope.codex.sqliteHome,environmentSqliteHome:scope.codex.environmentSqliteHome});await readonly(roots.nativeHome);await readonly(roots.sqliteHome);}adapters.set(scope.scope,createFrozenLegacyRecoveryAdapter({scope,workspaces:store,fence,sourceCustody:async()=>{await assertInputs();return {known:true};}}));}
 const inventory=async()=>{const result=[];for(const [scope,store]of stores)for(const task of (await store.list()).conversations)if(['pi','codex'].includes(task.engine??'pi')&&!task.workspaceRemoved&&!task.cleanupStarted)result.push({scope,taskId:task.id,engine:task.engine??'pi' as const});return result;};const members=await inventory();if(!members.length)throw restoreFail('enrollment_no_supported_tasks');
 const grouped=new GroupedRecoveryAdapter({groupId,fence,maxBytes:options.maxBytes,maxFiles:options.maxFiles,inventory,resolve:async(scope,id)=>adapters.get(scope)!.resolve(scope,id)}),adapter:NativeRecoveryAdapter={version:grouped.version,resolve:async(scope,id)=>{const header=await grouped.resolve(scope,id);return {...header,materialize:async lease=>{const group=await header.materialize!(lease);for(const source of group.sources)if(source.path)await readonly(source.path);await assertInputs();const validate=group.validate;return {...group,validate:async()=>{await assertInputs();await validate();}} as NativeRecoveryGroup;}};}};
 await mkdir(options.root,{recursive:true,mode:0o700});const coordinator=new BackupCoordinator({root:options.root,adapter,maxBytes:options.maxBytes,maxFiles:options.maxFiles,captureTimeoutMs:options.captureTimeoutMs}),status=await coordinator.capture(members[0].scope,members[0].taskId,members[0].engine);if(status.state!=='protected')throw restoreFail('legacy_capture_'+status.state);const point=await coordinator.sealedCheckpoint(members[0].scope,members[0].taskId);if(!point)throw restoreFail('legacy_capture_unsealed');await assertInputs();return {point,assertInputs};
}

/** Compose native source readers after the caller has established the physical
 * read-only cut. This adapter does not grant or qualify an OS export. */
export function createFrozenLegacyRecoveryAdapter(options:{scope:FrozenLegacyScope;workspaces:Workspaces;fence:WriterAdmissionFence;sourceCustody:()=>Promise<{known:boolean}>}):NativeRecoveryAdapter {
 const {scope,workspaces:store,fence,sourceCustody}=options,engines:{pi?:PiNativeRecoveryAdapter;codex?:CodexNativeRecoveryAdapter}={};
 if(scope.pi)engines.pi=new PiNativeRecoveryAdapter({scope:scope.scope,workspaces:store,...scope.pi,fence,sourceCustody});
 if(scope.codex)engines.codex=new CodexNativeRecoveryAdapter({scope:scope.scope,workspaces:store,codexHome:scope.codex.home,...scope.codex,fence,sourceCustody});
 return new CombinedNativeRecoveryAdapter({workspaces:store,...engines,fence});
}
