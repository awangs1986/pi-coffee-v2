import {automatedConversationRequest} from '../../shared/conversation-relay.js';
import {remoteInput} from '../../shared/runner-input.js';
import {PluginPolicy} from '../../shared/plugin-policy.js';
import type {ReportInput,TrustedFileSpec} from '@pi-coffee/desktop-provider';
import {invocation,operationNames,projectModelReport} from './client.js';
import {DesktopReleases,type DesktopLease} from './desktop-releases.js';
import {DesktopTurn,desktopEntries,desktopLimit,desktopQuery} from './desktop.js';
import {randomBytes,randomUUID} from 'node:crypto';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {json,readJson} from '../../shared/http.js';
import type {Runner,RunnerManager} from '../runners.js';
import {independentAddress,testAddress} from '../runner-ssh.js';
import type {TransferServer} from '../transfer.js';
import {mergeUploadChecks,UnconfirmedAssistanceRevocation} from '../sshme-continuity.js';
import {authorize,type ManagedProvider as DesktopProvider} from '../desktop-authority.js';
import type {DesktopBinding} from '../desktop-provider.js';
import type {ImageInput} from '../../shared/protocol.js';
import {settleOperation,reconcileDesktop,readOperation,readTaskSafety,revokeTask,confirmRevocation,
 continuationChoices,findHistory,findWork,pendingWork,sameWorkTarget,type WorkReference,type WorkRoute} from './operations.js';
import type {ToolReleases} from './releases.js';
import {ToolRegistry,refused,object,type Loader,type Active} from './registry.js';
import type {ProjectSource} from './project-inputs.js';
import {connectionEpoch,isSavedKey,type ConnectionEpoch,type ConnectionStore,type SavedKey,type SavedConnection,type TestPlatform} from '../work-connections.js';
import {TemporaryRunners,type TemporaryKey,type ConnectionCheck,type NativeDesktopIntent} from './temporary.js';
import {changeTarget,choiceBinding,choiceVersion,chosenTest,independentChoice,needsTestPlatform,readTargets,selectTestTarget} from '../test-targets.js';
import {runnerCapabilities,targetId,type Capability} from './runner.js';
import {transferCapability} from './transfer.js';

type Target=Omit<NonNullable<Awaited<ReturnType<RunnerManager['boundTarget']>>>, 'withConnection'> & {
 withConnection<T>(open:(row:Runner,knownHosts:string,password?:string)=>T,check?:ConnectionCheck):Promise<T>;
 nativeDesktop?:NativeDesktopIntent;validLogin?:()=>Promise<boolean>;confirmDelivery?:()=>Promise<void>;
 blocked?:boolean;readiness?:{windowsReady:boolean;wslReady:boolean};
};
interface Context {
 transfer?:Pick<TransferServer,'bind'>;
 scope:string;task:string;engine:'pi'|'codex';generation:string;workspace:string;
 requireInputSnapshot?:boolean;statusUrl?:string;
 projectIdentity?:string;projectId?:string;temporaryGeneration?:()=>Promise<string|undefined>;assistanceOnly?:boolean;manager?:RunnerManager;sshme?:RunnerManager;current:()=>Promise<boolean>;
}
export type Binding=Context & {target:(id:string)=>Promise<Target|undefined>;
 projectInput:(id:string)=>Promise<ProjectSource|Turn['personalFailure']|null>};
type ClientState={ready:boolean;images:boolean;modelKey?:string};
type Origin=WorkRoute['origin'];
// The first relevant search starts the work. Concurrent searches share
// the result, including failure. Dropping a turn drops all three promises.
function deferred<T>(start:()=>Promise<T>){
 let result:Promise<T>|undefined;
 return ()=>result??=start();
}
type Resource={
 prepareDesktop?:()=>Promise<void>;checkLimit?:boolean;
 id:string;origin:Origin;target?:Target;invalidTestingConfig?:boolean;
 reports?:DesktopProvider['reports'];cancel:AbortController;
 installDesktop?:()=>DesktopTurn|undefined;switching?:boolean;observation?:symbol;
 desktop?:DesktopTurn;lease?:DesktopLease;desktopCancel?:AbortController;desktopMode?:ReturnType<typeof desktopLimit>;frame?:string;documentOwner?:string;
};
type Turn={
 id:string;requestId:string;work:boolean;routeGroup?:string;personalRequest?:WorkRoute['intent'];resources:Map<Origin,Resource>;
 personalRelation?:string;projectReadRelation?:string;
 projectEpoch?:symbol|null;queuedTarget?:string;ready?:Promise<void>;preparationFailure?:'turn_preparation_failed'|'binding_changed';
 prepareProject?:()=>Promise<void>;prepareTesting?:()=>Promise<void>;
 targetVersion?:number;permissionVersion?:number;desktopStopped?:boolean;desktopRestricted?:boolean;nativeDesktopTest?:boolean;
 narrowing?:Promise<boolean>;recheckAttachment?:()=>Promise<void>;
 projectUnknown?:boolean;project?:{revision:string;workdir:string;available:boolean};temporary?:TemporaryKey[];
 connectionEpoch?:ConnectionEpoch;aliases?:Map<TemporaryKey,SavedKey>;
 initializing:boolean;personalStopped?:boolean;needsChoice?:boolean;preparePersonal?:()=>Promise<void>;preparing?:Promise<void>;settling?:Promise<void>;
 personalFailure?:'sshme_attachment_changed'|'sshme_preparation_failed';
};
// Only immutable Work pins survive settlement. Never retain the input body,
// the page proof, a temporary login, a device resource or a registry ticket.
type Continuation=Pick<Turn,'requestId'|'routeGroup'|'projectEpoch'|'projectReadRelation'|'personalRelation'|'personalRequest'|
 'connectionEpoch'|'targetVersion'|'permissionVersion'|'queuedTarget'|'needsChoice'|'desktopStopped'|'narrowing'|'recheckAttachment'|'nativeDesktopTest'> &
 {generation:string;policy:{inspect:boolean;desktop:boolean}};
function resource(turn:Turn|undefined,id:string){
 if(turn)for(const item of turn.resources.values())if(item.id===id)return item;
}
function testPurpose(platform?:TestPlatform,work?:WorkReference):TestPlatform|undefined{
 return platform??(work?.platform==='windows'||work?.platform==='linux'?work.platform:undefined);
}
// Ambiguous history cannot choose a continuation. An independent GUI
// target is bound by the current login, never by a history lookup.
function needsChoice(round:Turn,resource?:Resource){
 return round.needsChoice&&!resource?.target?.nativeDesktop;
}
function nativeDesktopTesting(round:Turn){
 // An admitted loan or an already requested native GUI test keeps its
 // purpose for this request, including a resumed native goal.
 return round.nativeDesktopTest||round.personalRequest==='test'||remoteInput(round.requestId).singleUse;
}
// The agent supplies selectors. Neither prompt text nor tool ranking selects
// a machine. A receipt is resolved before this point and cannot be retargeted.
function selectRoute(round:Turn,request:Partial<WorkRoute>,resume?:WorkReference){
 let {origin,intent}=resume??request;
 const denied=()=>refused('intent_not_authorized');
 const desktop=origin&&round.resources.get(origin)?.target?.nativeDesktop;
 if(desktop)return intent&&intent!==desktop?denied():{origin:origin!,intent:desktop};
 if(intent==='maintain'){
  if(!round.work||!origin||origin==='testing'||origin==='sshme')return denied();
  return {origin,intent} as const;
 }
 if(!origin){
  if(intent==='assist'||!intent&&round.personalRequest)origin='sshme';
  else{
   if(round.temporary)return {...refused('choose_temporary_target'),targets:round.temporary,
    next:'Use the requested target label or origin=testing for the dedicated runner.'};
   if(round.ready&&remoteInput(round.requestId).singleUse)return refused('temporary_target_expired');
   if(round.projectUnknown)return refused('project_source_unverified');
   origin=round.project||round.personalRequest==='test'?'sshme':'testing';
   intent='test';
  }
 }
 if(origin!=='sshme'){
  if(!round.work||intent==='assist')return denied();
  return {origin,intent:'test'} as const;
 }
 if(round.personalRequest==='test')return intent==='assist'?denied():{origin,intent:'test'} as const;
 if(intent!=='test')return {origin,intent:'assist'} as const;
 if(!round.work||round.projectUnknown)return denied();
 // A test on a continuous login does not relocate the project. Both the
 // normal and recovery paths must still bind this turn's live relationship
 // and compare its exact identity with the evidenced receiver below.
 if(resume&&!round.project&&(!resume.fact||resume.name!=='runner.exec'||!round.personalRelation||round.personalStopped))
  return denied();
 return {origin,intent:'test'} as const;
}
const personalRequired=()=>({...refused('sshme_reconfirmation_required'),matches:[],
 next:'Confirm /sshme for this personal operation. Do not substitute another device.'});
function workChoice(ref:WorkReference,personal:boolean){
 const fact=ref.fact?{job:ref.job||undefined,platform:ref.platform||undefined}:{};
 if(isSavedKey(ref.origin))return {label:'Saved SSH connection',target:ref.origin,...fact,...(ref.fresh?{}:{workRef:ref.workRef})};
 if(ref.origin.startsWith('T'))return {label:'Temporary SSH connection',target:ref.origin,workRef:ref.workRef};
 const label=ref.origin==='testing'?'Project test':ref.intent==='test'?'Temporary personal test':
  ref.name==='runner.transfer'?'Personal file':ref.name==='desktop.run'?'Personal desktop':'Personal command';
 // A choice requests clarification, not fresh credentials. Only a check of
 // the selected resource can establish whether a connection is missing.
 if(ref.origin==='sshme'&&!personal)return {label};
 return {label,origin:ref.origin,intent:ref.intent,...fact,...(ref.fresh?{}:{workRef:ref.workRef})};
}
const testingGuidance={
 runner_busy:'The designated test machine is reserved. Wait or ask for an authorized alternative.',
 runner_offline:'The designated test machine is unreachable. Check its connection in test settings.',
 testing_paused:'Testing is paused. Wait for the testing restriction to be lifted.',
 testing_policy_unknown:'The testing policy could not be verified. Ask the operator to check it.',
 testing_config_invalid:'Check the test machine settings. The configuration is unreadable.'
};
type ReceiptRoute={origin:Origin;generation:string;revision:string;relationship?:string};
type Channel={receipt?:ReceiptRoute;client?:ClientState&{retired:AbortController};document?:{owner:string;spec:TrustedFileSpec};notice?:{target:string;text:string};runtimeId:string;provider?:DesktopProvider;token:string;binding:Binding;registry:ToolRegistry;turn?:Turn;version:number;
 inputs:Map<string,InputSnapshot>;continuation?:Continuation;statusToken?:string};
function changeClient(ch:Channel,client:ClientState){
 const previous=ch.client;
 ch.client={...client,retired:new AbortController()};
 if(ch.turn)for(const item of ch.turn.resources.values())delete item.frame;
 previous?.retired.abort();
}
// A single explicit document names what to verify. It grants neither a
// launch nor permission to edit. Keep this aligned with R14.1 document.mjs.
function documentPath(text:string){
 if(text.length>8192||/[\r\n]/.test(text))return;
 const paths=[...text.matchAll(/[a-z]:[\\/]|\\\\/gi)];
 if(paths.length!==1)return;
 const at=paths[0].index!;
 const prefix=text.slice(0,at);
 const quote=/["“‘'\x60]$/.exec(prefix)?.[0];
 const verb=quote?prefix.slice(0,-1):prefix;
 if(!/(?:打开|修改|编辑|保存到|另存为|写入|保存|\bopen|\bedit|\bsave(?: as| to)?|\bwrite to)\s*$/i.test(verb))return;
 const tail=text.slice(at);
 const end=quote==='“'?'”':quote==='‘'?'’':quote;
 const path=end?tail.split(end,1)[0]:tail.split(/[，。！？,;；\s]/,1)[0];
 if((end&&!tail.includes(end))||!/^[a-z]:\\[^:*?"<>|\x00-\x1f/]+\.[a-z0-9_+-]{1,32}$/i.test(path))return;
 if(path.slice(3).split('\\').some(part=>!part||/[. ]$/.test(part)||/^(?:con|nul|aux|prn|lpt\d|com\d)(?:\.|$)/i.test(part)))return;
 if(/\.(?:exe|dll|msi|cmd|bat|ps1|vbs|vbe|com|cpl|js|jse|hta|scr|wsf|wsh|lnk|url|reg|pif)$/i.test(path))return;
 return path;
}
const reportMetadata=new Set(['tool','version','status','phase','code','executor','source','fallbackReason','route','dispatch','effect']);
const reportAnnotations=new Set(['expected','actual','cause','confidence','evidence','outcome']);
// The registry validates the string-field schema. Report IDs must be exclusive.
function reportInput(args:Record<string,unknown>):args is Record<string,unknown>&ReportInput {
 return typeof args.eventId==='string'&&args.operationId===undefined||
  typeof args.operationId==='string'&&args.eventId===undefined;
}
// Keep ordinary account IDs stable. Reserve @local for the legacy unnamed
// Host and escape literal @ prefixes; never collide with an actual account.
export const desktopScope=(s:string)=>s===''?'@local':s.startsWith('@')?'@'+s:s;
export const hostScope=(s:string)=>s==='@local'?'':s.startsWith('@@')?s.slice(1):s;
const key=(scope:string,task:string)=>JSON.stringify([scope,task]);
const stores=(roots:(string|undefined)[])=>[...new Set(roots.filter((value):value is string=>!!value))];
type InputSnapshot={generation:string;projectEpoch?:symbol|null;connections?:ConnectionEpoch;relation?:string;
 targetVersion?:number;permissionVersion?:number;projectReadRelation?:string};
// A damaged desktop restriction must not become a control grant. Preserve
// the original file and withhold only the affected runner's desktop.
function unavailableDesktopLimit(){
 console.warn('[pi-coffee] desktop_restriction_unavailable');
 return undefined;
}

/** The process has a directory endpoint, never a durable grant to a device. */
export class CoffeeTools {
 readonly temporary=new TemporaryRunners();
 // Capture versions before the first await and publish them only after
 // command acceptance succeeds. A duplicate cannot replace an earlier pin.
 rememberInput(scope:string,task:string,requestId:string,sshme?:RunnerManager,relation?:string){
  const channel=this.channels.get(key(scope,task));
  if(!channel||channel.binding.assistanceOnly||automatedConversationRequest(requestId))return;
  const {manager,projectIdentity,generation}=channel.binding;
  const pending=channel.inputs,input:InputSnapshot={generation,projectEpoch:sshme?.projectVersion(task),
   targetVersion:manager?.targetVersion,permissionVersion:manager?.permissionVersion};
  if(projectIdentity&&sshme)input.connections=connectionEpoch(sshme.connectionStores(task,projectIdentity,channel.binding.projectId));
  if(relation)input.relation=relation;
  else if(!remoteInput(requestId).sshme)input.projectReadRelation=sshme?.projectReadRelation(task);
  return ()=>{if(channel.inputs===pending&&!pending.has(requestId))pending.set(requestId,input);};
 }
 forgetInput(scope:string,task:string,requestId:string){
  const pending=this.channels.get(key(scope,task))?.inputs,input=pending?.get(requestId);
  pending?.delete(requestId);
  return input;
 }
 revokeTemporary(scope:string,task?:string){
  this.temporary.revoke(scope,task);
  for(const ch of this.channels.values()){
   if(ch.binding.scope!==scope||task&&ch.binding.task!==task)continue;
   // Detach admissions that are still waiting for the command receipt.
   ch.inputs=new Map();
   delete ch.continuation;
   delete ch.receipt;
   const round=ch.turn;
   if(round){
    // A missing login inventory is not permission to switch to the
    // dedicated default. Fence dispatch, status and subsequent settlement.
    // Already running dedicated commands keep their own cancellation signal.
    round.preparationFailure='binding_changed';
    delete round.connectionEpoch;
    delete round.preparePersonal;
    ch.binding.sshme?.discardAssociation(ch.binding.task,round.requestId);
    for(const item of round.resources.values()){
     if(item.origin==='testing')void this.detachDesktop(ch,item);
     else this.retire(ch,round,item);
    }
   }
  }
 }
 private readonly pendingDesktop=new Map<string,Set<()=>void>>();
 private stopping=new Map<string,Promise<void>>();
 private desktopStopUnknown=false;
 desktopReturned(){
  if(this.provider instanceof DesktopReleases&&this.provider.unavailable&&!this.provider.journal)return false;
  try{return !this.stopping.size&&!this.desktopStopUnknown&&this.provider?.journal?.controlReturned()!==false;}
  catch{return false;}
 }
 // Mask the capability before waiting. Closing a desktop must not end a
 // command lease, change an SSH login or re-authorize this turn on re-enable.
 async disableDesktop(){
  if(this.policy.snapshot().desktop)throw Error('desktop_still_enabled');
  for(const ch of this.channels.values()){
   if(ch.continuation)ch.continuation.policy.desktop=false;
   const round=ch.turn;
   if(!round)continue;
   const policy=this.turnPolicy.get(round);
   if(policy)policy.desktop=false;
   round.desktopStopped=true;
   for(const item of round.resources.values())void this.detachDesktop(ch,item);
  }
  await Promise.all(this.stopping.values());
  return this.desktopReturned();
 }
 maintenanceBlocked(){
  if(this.provider?.delivery?.release==='Rust'||this.provider instanceof DesktopReleases&&this.provider.unavailable){
   try{if(!this.provider.journal?.retirement().ready)return true;}catch{return true;}
  }
  return this.pendingDesktop.size>0||this.stopping.size>0||this.handoffs.size>0||
   [...this.activity.values()].some(row=>row.unknown||row.inFlight||row.revoking||row.unresolved);
 }
 private readonly activity=new Map<string,{
  revision:number;revoked:boolean;unknown:boolean;root?:string;unresolved:number;inFlight:number;revoking:number;
 }>();
 private state(scope:string,task:string){
  const id=key(scope,task);
  let row=this.activity.get(id);
  if(!row)this.activity.set(id,row={revision:0,revoked:false,unknown:false,unresolved:0,inFlight:0,revoking:0});
  return row;
 }
 private async readSafety(scope:string,task:string,...roots:(string|undefined)[]){
  const row=this.state(scope,task);
  const paths=stores([row.root,...roots]);
  const revision=row.revision;
  let unknown=false;
  if(paths.length){
   try{
    const saved=await Promise.all(paths.map(path=>readTaskSafety(path,scope,task)));
    const unresolved=saved.reduce((sum,v)=>sum+v.unresolved,0);
    if(revision!==row.revision)unknown=true;
    else if(unresolved!==row.unresolved){row.unresolved=unresolved;row.revision++;}
    if(!row.revoking&&saved.some(v=>v.unknown))unknown=true;
    if(!row.revoked&&saved.some(v=>v.revoked)){row.revoked=true;row.revision++;this.end(scope,task);}
   }catch{unknown=true;}
  }
  return {row,unknown};
 }
 async toolActivity(scope:string,task:string,...roots:(string|undefined)[]){
  const {row,unknown}=await this.readSafety(scope,task,...roots);
  return {revision:row.revision,revoked:row.revoked,unknown:unknown||row.unknown,
   inFlight:row.inFlight,unresolved:row.unresolved,revoking:!!row.revoking||this.stopping.has(key(scope,task))};
 }
 /** Last synchronous check after all scopes have been read. A turn may own
  * the channel, but cannot cross a revocation or an intervening operation. */
 maintenanceToolReady(scope:string,task:string,revision:number){
  const row=this.state(scope,task);
  return row.revision===revision&&!row.unknown&&!row.inFlight&&!row.unresolved&&!row.revoking&&!row.revoked;
 }
 private readonly handoffs = new Set<string>();
 /** Compare the observed activity revision and stop admission synchronously.
  * Revocation always remains possible and invalidates the handoff. */
 holdHandoff(scope:string,task:string,expectedRevision:number) {
  const id=key(scope,task), row=this.state(scope,task), channel=this.channels.get(id);
  const clear=()=> !row.unknown && !row.inFlight && !row.unresolved && !row.revoked && !row.revoking &&
    !this.stopping.has(id) && !this.channels.get(id)?.turn;
  if(this.handoffs.has(id) || row.revision!==expectedRevision || !clear())throw Error('Tool owner changed');
  this.handoffs.add(id);
  if(channel)channel.version++;
  let held=true;
  return {
   assertHeld:()=>{if(!held||!clear())throw Error('Tool handoff invalidated');},
   release:()=>{if(held){this.handoffs.delete(id);held=false;}},
  };
 }
 async revokeTools(scope:string,task:string,roots?:Promise<(string|undefined)[]>){
  const row=this.state(scope,task);
  this.revokeTemporary(scope,task);
  row.revoked=true;row.revision++;row.revoking++;
  this.end(scope,task);
  try{
   const paths=stores([row.root,...(await roots??[])]);
   const registered=await Promise.all(paths.map(path=>revokeTask(path,scope,task)));
   await this.stopping.get(key(scope,task));
   if(!row.unknown)await Promise.all(paths.map((path,i)=>registered[i]&&confirmRevocation(path,scope,task)));
  }catch(error){row.unknown=true;throw error;}
  finally{row.revoking--;row.revision++;}
 }
 private channels=new Map<string,Channel>();
 private sessions=new Map<string,Channel>();
 private statusReaders=new Map<string,Channel>();
 private readonly turnPolicy=new WeakMap<Turn,{inspect:boolean;desktop:boolean}>();
 // The initial grant is a ceiling. Every subsequent lookup and dispatch
 // can narrow it, including a policy read that fails closed.
 private permissions(round:Turn){
  const ceiling=this.turnPolicy.get(round)!;
  const live=this.policy.snapshot();
  ceiling.inspect&&=live.inspect;
  ceiling.desktop&&=live.desktop;
  return ceiling;
 }
 private desktopAllowed(ch:Channel,round:Turn){
  const {scope,task}=ch.binding;
  const policy=this.permissions(round);
  const safety=this.state(scope,task);
  if(!ch.provider||!policy.desktop||safety.unknown||safety.revoked||safety.revoking)return false;
  try{return ch.provider.accepts?.(desktopScope(scope),task)!==false;}
  catch{
   // A failed provider check can only take away desktop permissions.
   policy.desktop=false;
   return false;
  }
 }
 constructor(private provider?:DesktopProvider,private releases?:ToolReleases,private policy=new PluginPolicy()){}
 open<T extends string|undefined>(url:T,ctx:Context){
  const id=key(ctx.scope,ctx.task);
  this.state(ctx.scope,ctx.task).root=ctx.manager?.root??ctx.sshme?.root;
  this.withdraw(ctx.scope,ctx.task);
  const binding:Binding={...ctx,target:async id=>resource(channel.turn,id)?.target,
   projectInput:async id=>{
    const round=channel.turn;
    const item=resource(round,id);
    if(!round||!item)return null;
    if(item.origin==='sshme'){
     if(round.personalRequest==='test'&&(round.projectUnknown||round.project&&
      (round.project.revision!==item.target?.revision||round.project.workdir!==item.target?.runner.workdir)))return null;
     return;
    }
    if(round.projectUnknown)return null;
    if(!round.project)return;
    if(round.project.available||round.personalRelation)await this.preparePersonal(round);
    if(round.personalFailure)return round.personalFailure;
    const readOnly=round.projectReadRelation;
    const source=round.resources.get('sshme')?.target??(readOnly&&item.origin!=='testing'?
     await ctx.sshme?.projectReader(ctx.task,ctx.workspace,readOnly):undefined);
    if(!source||source.revision!==round.project.revision||source.runner.workdir!==round.project.workdir||
       !await source.valid()||channel.turn!==round||round.settling)return null;
    return source;
   }};
  const owner={scope:desktopScope(ctx.scope),task:ctx.task};
  const select:Capability={
   definition:selectTestTarget,
   load:async()=>({invoke:async(args,signal,_operation,active)=>{
    const round=channel.turn;
    if(!round?.work||round.id!==active.turn||!round.connectionEpoch||!ctx.projectIdentity||!ctx.sshme)
     return refused('binding_changed');
    const pins=round.connectionEpoch;
    const current=()=>channel.turn===round&&!round.settling&&round.connectionEpoch===pins&&!signal.aborted;
    try{
     const entries=await readTargets(ctx.sshme.connectionStores(ctx.task,ctx.projectIdentity,ctx.projectId));
     if(!await ctx.current()||!current())return refused(this.state(ctx.scope,ctx.task).revoked?'permission_revoked':'binding_changed');
     if(choiceVersion(entries)!==active.target)return refused('selection_changed');
     if((args.action==='set'||args.action==='borrow')&&(args.target==='sshme'||args.target==='testing')){
      const personal=args.target==='sshme';
      if(personal)await this.preparePersonal(round);else await round.prepareTesting?.();
      const login=round.resources.get(args.target)?.target;
      if(!login||personal&&(!login.workVersion||login.workVersion!==ctx.sshme.projectReadRelation(ctx.task)||
         !await login.valid()))return refused('target_changed');
      return await changeTarget(entries,pins,args,current,{target:args.target,platform:login.platform,binding:choiceBinding(targetId(login))});
     }
     return await changeTarget(entries,pins,args,current);
    }catch(error){
     if(this.state(ctx.scope,ctx.task).revoked)return refused('permission_revoked');
     if(!current()||error instanceof Error&&error.message==='binding_changed')return refused('binding_changed');
     if(error instanceof Error&&error.message==='selection_changed')return refused('selection_changed');
     if(error instanceof SyntaxError||['ENOSPC','EDQUOT','EIO','EROFS','EACCES','EPERM'].includes((error as NodeJS.ErrnoException)?.code??''))
      return {...refused('selection_storage_failed'),next:'Preference not saved. Independently authorized SSH can continue on the requested host.'};
     return refused('selection_unavailable');
    }
   }})
  };
  const inspect:Capability={
   definition:{name:'runner.inspect',version:1,description:'Check the current target and dedicated test policy without connecting. Unverified discovery is not a pause. Never run tests on the Host.',
    aliases:['测试机','测试环境','remote machine','test environment'],tags:['runner','environment'],effect:'read',
    scopes:['work'],providerId:'host',entrypointId:'runner.inspect',priority:1,timeoutMs:5000,
    inputSchema:{type:'object',properties:{},additionalProperties:false}},
   load:async()=>({invoke:async(_args,_signal,_op,active)=>{
    const round=channel.turn,turn=resource(round,active.turn);
    if(!round||!turn)return refused('binding_changed');
    const t=turn.target;
    if(!t)return {...refused('target_unavailable'),next:'No managed target here. For new work, use the provided independent SSH login when authorized. Never test on the production Host.'};
    if(!this.permissions(round).inspect||this.releases?.unavailable('runner.inspect'))return refused('provider_unavailable');
    const reader=this.releases?.reader();
    try{
     // A named login is not the dedicated test runner. Its public label
     // is attached below, independent of the underlying SSH transport.
     const summary=t.validLogin?undefined:await reader?.inspect({purpose:t.purpose,platform:t.platform});
     return {status:'observed',state:'configured',purpose:t.purpose,engine:ctx.engine,selectedBy:active.selectedBy,alias:t.alias,platform:t.platform,revision:t.revision.slice(0,12),
      // Only the dedicated runner reaches this point through both policy and binding checks.
      ...(turn.origin==='testing'?{testingPolicy:'allowed',connectivity:'unchecked',login:'managed'}:{}),
      ...(reader?{implementation:reader.version,summary}:{})};
    }finally{reader?.release();}
   }})};
  // This Host-local write is scoped independently of the Windows channel.
  // Never accept a user, device, path or binding from the client.
  const report:Capability={
   definition:{name:'work.report',entrypointId:'work.report',providerId:'host',version:1,scopes:['work'],
    effect:'write',priority:1,timeoutMs:5000,tags:['diagnostic','failure'],
    aliases:['report','repor','错误报告','上报错误','补报原因','report failure'],
    description:'Attach a reason or resolution to eventId or report a business failure by operationId. Give one ID. Do not include sensitive data. Never retries input.',
    inputSchema:{type:'object',additionalProperties:false,properties:{
     ...Object.fromEntries(['eventId','operationId','actual','expected','cause','evidence','outcome','resolutionOperationId']
      .map(field=>[field,{type:'string',minLength:1,maxLength:512}])),
     confidence:{type:'string',enum:['suspected','verified','unknown']}}}},
   load:async()=>({invoke:async(args,signal,_id,active)=>{
    const turn=resource(channel.turn,active.turn);
    if(!turn?.reports||signal.aborted||turn.id!==active.turn)return refused('report_unavailable');
    if(!reportInput(args))return refused('invalid_report');
    try{
     const saved=await turn.reports.report(owner,args);
     return {status:'verified',eventId:saved.eventId};
    }catch(error){
     const reason=(error as Error).message;
     return ['report_not_found','invalid_report'].includes(reason)?refused(reason):
      {status:'error',reason:'report_unavailable',canReplay:false};
    }
   }})};
  // Build the optional declarations before publishing this channel. A malformed
  // desktop schema must neither leave partial tools nor hide SSH and files.
  const catalog=(provider?:DesktopProvider)=>{
   const loaders:Record<string,Loader>=Object.create(null);
   const registry=new ToolRegistry('work',loaders);
   const extra=desktopEntries(provider,id=>({invoke:(...args)=>this.invokeDesktop(channel,id,...args)}));
   for(const {definition,load} of [inspect,...(ctx.assistanceOnly?[]:[select]),...runnerCapabilities(binding),transferCapability(binding),
    ...(provider?.reports&&!ctx.assistanceOnly?[report]:[]),...extra]){
    if(Object.hasOwn(loaders,definition.entrypointId))throw Error('Duplicate capability');
    loaders[definition.entrypointId]=load;
    if(!registry.register(definition))throw Error('Invalid capability '+definition.name);
   }
   return {registry,provider};
  };
  let tools:ReturnType<typeof catalog>|undefined;
  if(!url)tools={registry:new ToolRegistry('work',{}),provider:undefined};
  else try{
   const selected=this.provider?.forTask?this.provider.forTask(owner.scope,owner.task):this.provider;
   if(selected&&selected.accepts?.(owner.scope,owner.task)!==false)tools=catalog(selected);
  }catch{console.warn('[pi-coffee] desktop_manifest_unavailable');}
  const channel:Channel={runtimeId:randomUUID(),binding,...(tools??catalog()),token:randomBytes(32).toString('base64url'),version:0,inputs:new Map()};
  this.channels.set(id,channel);
  if(url)this.sessions.set(channel.token,channel);
  if(ctx.statusUrl&&!ctx.assistanceOnly){
   channel.statusToken=randomBytes(32).toString('base64url');
   this.statusReaders.set(channel.statusToken,channel);
  }
  return {url,token:channel.token,assistanceOnly:ctx.assistanceOnly,
   workStatus:ctx.statusUrl&&channel.statusToken?{url:ctx.statusUrl,token:channel.statusToken}:undefined,
   // Only the Host can certify an empty native thread replacement. Never
   // carry a live grant, a document proof or a tool handle across it.
   rebindGeneration:(from:string,to:string)=>{
    if(this.channels.get(id)!==channel||binding.generation!==from||!to||to===from)return false;
    this.end(ctx.scope,ctx.task);
    delete channel.document;delete channel.notice;
    binding.generation=to;
    return true;
   },
   updateClient:({ready,images}:ClientState)=>{
    if(ctx.engine!=='codex'||ctx.assistanceOnly||this.channels.get(id)!==channel)return;
    changeClient(channel,{ready,images:ready===true&&images===true});
   },
   dispose:()=>{if(this.channels.get(id)===channel)this.withdraw(ctx.scope,ctx.task);}};
 }
 // Look up only open Work channels from this authenticated account. The
 // provider redacts notes on write. Never forward private event identifiers.
 async desktopReport(scope:string,eventId:unknown){
  if(typeof eventId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(eventId))return;
  const id=eventId.toLowerCase(),account=desktopScope(scope);
  for(const [key,channel] of this.channels){
   const {binding:b,provider}=channel;
   if(b.scope!==scope||b.assistanceOnly||!provider?.reports)continue;
   const eligible=()=>this.channels.get(key)===channel&&provider.accepts?.(account,b.task)!==false;
   if(!eligible()||!await b.current()||!eligible())continue;
   const [event]=await provider.reports.list({scope:account,task:b.task},{eventId:id});
   if(!event||event.eventId!==id||!await b.current()||!eligible())continue;
   const system=Object.fromEntries(Object.entries(event.system).filter(([name,value])=>
    typeof value==='string'&&(reportMetadata.has(name)&&/^[a-z0-9_.-]{1,64}$/i.test(value)||
    name==='at'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value))));
   const notes=event.notes.map(note=>Object.fromEntries(Object.entries(note).filter(([name,value])=>
    reportAnnotations.has(name)&&typeof value==='string'&&value.length<=512)));
   return {eventId:id,system,notes};
  }
 }
 // A Web refresh can follow the last actual GUI action in this Work, not
 // a search, target supplied by a browser, or another conversation's login.
 // undefined keeps the existing dedicated read. null means the private
 // route was retired. Never substitute the dedicated device in that case.
 async privateReceipt(scope:string,task:string,generation:string){
  const id=key(scope,task),ch=this.channels.get(id),route=ch?.receipt;
  if(!ch||!route||route.origin==='testing')return;
  const b=ch.binding,{sshme,manager,projectIdentity}=b;
  const live=async()=>this.channels.get(id)===ch&&ch.receipt===route&&b.generation===generation&&
   await b.current()&&this.channels.get(id)===ch&&ch.receipt===route;
  if(!manager||!sshme||!projectIdentity||b.assistanceOnly||route.generation!==generation||!await live())return null;
  const {origin,revision,relationship}=route;
  if(origin==='sshme'){
   if(!relationship||sshme.projectReadRelation(task)!==relationship||
      !await sshme.hasLiveWorkSession(task)||sshme.projectReadRelation(task)!==relationship||!await live())return null;
   return {purpose:'sshme' as const,revision,version:relationship};
  }
  if(!isSavedKey(origin)||!ch.provider?.savedWindows)return null;
  for(const {store,project} of sshme.connectionStores(task,projectIdentity,b.projectId)){
   const row=(await store.snapshot(project)).rows.find(r=>r.target===origin);
   if(!row)continue;
   const login=this.temporary.saved(task,manager,store,project,row);
   if(login.revision!==revision||!login.windows||!await login.valid()||!await live())return null;
   return {purpose:'saved' as const,revision,version:origin};
  }
  return null;
 }
 // No HTTP surface. The task controller knows the requested document and
 // launch identity independently of model calls or text from the screen.
 desktopWork(scope:string,task:string){
  const ch=this.channels.get(key(scope,task)),turn=ch?.turn?.resources.get('testing');
  if(!ch||!turn?.desktop||ch.turn?.settling||!turn.documentOwner)return;
  const desktop=turn.desktop,owner=turn.documentOwner,work=desktop.work();
  if(!work)return;
  return {...work,expectDocument:async(spec:TrustedFileSpec|null)=>{
   const snapshot=spec&&Object.freeze({path:spec.path,expectedText:spec.expectedText,sha256:spec.sha256});
   if(!await desktop.current()||ch.turn?.resources.get('testing')!==turn||ch.turn?.settling||turn.cancel.signal.aborted)throw Error('binding_changed');
   if(snapshot)ch.document={owner,spec:snapshot};
   else delete ch.document;
  }};
 }
 // Invoke from a normal Work completion hook while the agent can still
 // receive tool results. end() remains an immediate stop on cancel/revoke.
 async finish(scope:string,task:string){
  const ch=this.channels.get(key(scope,task)),turn=ch?.turn?.resources.get('testing');
  if(!turn?.desktop)return;
  const result=await turn.desktop.finish();
  if(ch?.turn?.resources.get('testing')===turn&&!turn.cancel.signal.aborted)return result;
 }
 async settle(scope:string,task:string){
  const ch=this.channels.get(key(scope,task)),round=ch?.turn;
  if(!ch||!round)return;
  if(round.work&&!round.initializing&&!round.preparationFailure&&!round.settling){
   const login=ch.binding.sshme?.projectReadRelation?.(task);
   const personal=round.resources.get('sshme')?.target;
   const relationship=round.personalRelation??(login&&(personal?.workVersion===login||
    ch.binding.sshme?.hasAssociation(task,round.requestId))?login:undefined);
   // Only an authenticated native continuation can inherit the negotiated
   // set of routes. It still gets a new turn, handles and execution checks.
   ch.continuation={requestId:round.requestId,routeGroup:round.routeGroup??round.id,generation:ch.binding.generation,policy:{...this.permissions(round)},
    projectEpoch:round.projectEpoch,projectReadRelation:round.projectReadRelation,
    personalRequest:round.personalRequest==='assist'?'assist':undefined,
    personalRelation:(!round.personalStopped||round.narrowing)&&!round.personalFailure&&round.personalRequest!=='test'?relationship:undefined,
    narrowing:round.narrowing,recheckAttachment:round.recheckAttachment,
    connectionEpoch:round.connectionEpoch,targetVersion:round.targetVersion,permissionVersion:round.permissionVersion,
    queuedTarget:round.queuedTarget,needsChoice:round.needsChoice,desktopStopped:round.desktopStopped,
    nativeDesktopTest:nativeDesktopTesting(round)};
  }
  const turn=round.resources.get('testing');
  if(!turn?.desktop){this.releaseRound(ch);return;}
  return round.settling??=(async()=>{
   try{
    const result=await this.finish(scope,task);
    if(ch.turn===round&&result&&'reminder' in result&&result.reminder&&
       (!(turn.lease?.provider??ch.provider)?.deliversReminders||'notificationFailed' in result&&result.notificationFailed))
     ch.notice={target:targetId(turn.target),text:result.reminder};
   }finally{if(ch.turn===round)this.releaseRound(ch);}
  })();
 }
 end(scope:string,task:string){
  const ch=this.channels.get(key(scope,task));
  if(!ch)return;
  delete ch.continuation;
  this.releaseRound(ch);
 }
 private releaseRound(ch:Channel){
  const {scope,task}=ch.binding;
  this.state(scope,task).revision++;
  ch.version++;const previous=ch.turn;ch.turn=undefined;
  if(previous){
   delete previous.preparePersonal;
   ch.binding.sshme?.discardAssociation(task,previous.requestId);
   for(const item of previous.resources.values())this.retire(ch,previous,item);
  }
 }
 private retire(ch:Channel,round:Turn,item:Resource){
  if(round.resources.get(item.origin)!==item)return;
  round.resources.delete(item.origin);
  item.cancel.abort();
  item.target?.endPersonalTurn?.();
  void this.detachDesktop(ch,item);
 }
 // A stopped display must invalidate both the binding and any pending
 // observation before close can yield. Independent SSH work keeps its signal.
 private detachDesktop(ch:Channel,item:Resource){
  const {desktop,lease}=item;
  delete item.prepareDesktop;delete item.frame;delete item.observation;delete item.desktop;delete item.lease;delete item.installDesktop;
  item.desktopCancel?.abort();
  if(desktop)return this.stopDesktop(ch.binding.scope,ch.binding.task,desktop,lease);
  lease?.release();
 }
 private readonly closingDesktops=new WeakMap<DesktopTurn,Promise<void>>();
 private async invokeDesktop(ch:Channel,id:string,...args:Parameters<DesktopTurn['invoke']>){
  const round=ch.turn,turn=resource(round,id),{scope,task}=ch.binding;
  const [name,input,signal]=args;
  if(!round||!turn?.desktop||round.settling||signal.aborted)return refused('desktop_permission_required');
  if(!this.desktopAllowed(ch,round))
   return refused('provider_unavailable');
  if(turn.switching)return refused('desktop_busy');
  if(ch.provider instanceof DesktopReleases&&turn.lease?.identity!==ch.provider.current()){
   const previous=turn.desktop,barrier=previous.replacementBarrier();
   if(barrier)return refused(barrier);
   // A view, focus grant or pending write belongs to one provider. The
   // first operation across a switch must be a fresh, read-only lookup.
   delete turn.frame;
   if(name==='desktop.run'||input.requestControl===true)return refused('inspect_first');
   turn.switching=true;
   try{
    await this.stopDesktop(scope,task,previous,turn.lease,true);
    if(this.state(scope,task).unknown)return refused('desktop_stop_unconfirmed');
    if(signal.aborted||turn.cancel.signal.aborted||turn.desktop!==previous||ch.turn!==round||
       round.settling||needsChoice(round,turn)||round.resources.get(turn.origin)!==turn)return refused('binding_changed');
    if(!this.permissions(round).desktop)return refused('provider_unavailable');
    const next=turn.installDesktop?.();
    if(!next)return refused('provider_unavailable');
    turn.desktop=next;
   }finally{turn.switching=false;}
  }
  if(name!=='desktop.status'&&round.work&&turn.target)
   ch.receipt={origin:turn.origin,generation:ch.binding.generation,revision:turn.target.revision,
    relationship:turn.origin==='sshme'?turn.target.workVersion:undefined};
  return turn.desktop.invoke(...args);
 }
 private stopDesktop(scope:string,task:string,desktop:DesktopTurn,lease?:DesktopLease,replacing=false){
  const prior=this.closingDesktops.get(desktop);
  if(prior)return prior;
  const id=key(scope,task),row=this.state(scope,task);
  row.revision++;
  const closing=desktop.close().then(()=>{
   if(!desktop.stopConfirmed()||replacing&&desktop.replacementBarrier())throw Error('desktop_stop_unconfirmed');
  }).catch(()=>{
   lease?.refs.pin('unconfirmed');
   this.desktopStopUnknown=true;
   row.unknown=true;console.warn('[pi-coffee] desktop_stop_unconfirmed');
  }).finally(()=>{
   desktop.retire();
   lease?.release();
   row.revision++;
  });
  const close=Promise.all([this.stopping.get(id),closing]).then(()=>{
   if(this.stopping.get(id)===close)this.stopping.delete(id);
  });
  this.stopping.set(id,close);
  this.closingDesktops.set(desktop,close);
  return close;
 }
 withdraw(scope:string,task:string){
  const id=key(scope,task),ch=this.channels.get(id);
  if(!ch)return;
  ch.inputs=new Map();
  this.end(scope,task);this.sessions.delete(ch.token);this.channels.delete(id);
  if(ch.statusToken)this.statusReaders.delete(ch.statusToken);
  void ch.registry.close();
 }
 async revalidate(scope:string,assistanceTask?:string){
  for(const ch of this.channels.values()){
   const round=ch.turn;
   if(ch.binding.scope!==scope||!round||assistanceTask!==undefined&&ch.binding.task!==assistanceTask)continue;
   for(const t of round.resources.values()){
    if(!t.target||assistanceTask!==undefined&&t.origin!=='sshme')continue;
    if(!await (t.target.validLogin??t.target.valid)()){
     if(ch.turn!==round)continue;
     if(round.work)this.retire(ch,round,t);
     else this.end(scope,ch.binding.task);
    }else if(t.desktop&&!await t.desktop.current()&&ch.turn===round&&round.resources.get(t.origin)===t){
     await this.detachDesktop(ch,t);
    }
   }
  }
 }
 async close(){
  this.temporary.revoke();
  for(const {binding:b} of this.channels.values())this.withdraw(b.scope,b.task);
  try{await Promise.all(this.stopping.values());await this.provider?.shutdown?.();}
  finally{await this.releases?.close();}
 }
 async begin(scope:string,task:string,text:string,requestId:string,images?:ImageInput[],steer=false,queuedTarget?:string){
  const admitted=this.forgetInput(scope,task,requestId);
  if(this.handoffs.has(key(scope,task)))throw Error('Task handoff in progress');
  const ch=this.channels.get(key(scope,task));
  const {associated:continuation,personal,temporary,borrowed,personalOnly}=remoteInput(requestId);
  if(temporary&&(text.trimStart().startsWith('/')||!ch||steer||ch.binding.assistanceOnly||!ch.binding.manager))throw Error('temporary_target_expired');
  if(!ch){if(personal||continuation)throw Error('SSH assistance is unavailable');return;}
  const pending=ch.inputs,input=admitted?.generation===ch.binding.generation?admitted:undefined;
  const currentInput=()=>pending===ch.inputs&&input?.generation===ch.binding.generation;
  const hint=!personal&&!continuation&&!temporary&&!images?.length&&!ch.binding.assistanceOnly?input?.relation:undefined;
  // Direct integrations start at begin(). The Web path must use the
  // admission-time value even if no relationship existed at that point.
  const projectReadRelation=!personal&&!continuation&&!input?.relation?
   input?.projectReadRelation??(!admitted&&!ch.binding.requireInputSnapshot?ch.binding.sshme?.projectReadRelation(task):undefined):undefined;
  const targetVersion=input?.targetVersion??ch.binding.manager?.targetVersion;
  const permissionVersion=input?.permissionVersion??ch.binding.manager?.permissionVersion;
  const priorRound=ch.turn,prior=priorRound?.resources.get('sshme');
  let optional=false;
  if(steer&&(priorRound?.temporary||priorRound?.personalRequest==='test'))throw Error('loan_in_progress');
  if(continuation){
   if(!ch.binding.sshme||ch.binding.assistanceOnly)throw Error('SSH assistance is unavailable');
   optional=await ch.binding.sshme.claimAssociation(task,text,requestId,images,!steer&&queuedTarget!==undefined);
   if(this.channels.get(key(scope,task))!==ch||ch.turn!==priorRound)throw Error('turn_changed');
  }
  // Steering joins the existing native turn. Do not retire its handles before
  // validating the input, and never convert an ordinary steer into assistance.
  if(steer){
   if(!priorRound&&ch.binding.assistanceOnly&&!personal)return;
   if(priorRound?.ready)await priorRound.ready;
   if(!priorRound||priorRound.initializing||priorRound.preparationFailure||priorRound.settling||!await ch.binding.current()||ch.turn!==priorRound)
    throw Error('target_changed');
   if(queuedTarget!==undefined)await priorRound.prepareTesting?.();
   const testing=priorRound.resources.get('testing');
   if(!personal&&priorRound.work&&priorRound.targetVersion!==ch.binding.manager?.targetVersion)throw Error('target_changed');
   if(queuedTarget!==undefined){
    const pinned=testing?.invalidTestingConfig?'invalid-testing-config':testing?.target?.revision??'none';
    if(!testing||queuedTarget!==pinned||ch.turn!==priorRound||priorRound.settling)throw Error('target_changed');
   }
   const plain=!personal&&!continuation&&!!input&&priorRound.work;
   const stopPersonal=()=>{
    // A stop may race a deferred grant being claimed by tool search.
    priorRound.personalStopped=true;
    delete priorRound.narrowing;
    delete priorRound.projectReadRelation;
    delete priorRound.preparePersonal;
    ch.binding.sshme?.discardAssociation(task,priorRound.requestId);
    ch.binding.sshme?.discardAssociation(task,requestId);
    const active=priorRound.resources.get('sshme');
    if(active)this.retire(ch,priorRound,active);
   };
   if(!personal&&priorRound.work&&/^(停止|停下|别动了|暂停|stop|pause)[。！! ]*$/i.test(text.trim())){
    priorRound.desktopStopped=true;
    for(const item of priorRound.resources.values())
     if(item.origin!=='sshme')void this.detachDesktop(ch,item);
    stopPersonal();return false;
   }
   if(plain&&(prior||priorRound.preparePersonal||priorRound.preparing)){
    // Steering cannot add a grant or wait for a personal record read.
    // A restriction may only narrow the original relationship. Enqueue it
    // before future accesses even when this turn's proof is still pending.
    const mode=desktopLimit(text);
    const pinned=priorRound.personalRelation??prior?.target?.workVersion??
     (ch.binding.sshme?.hasAssociation(task,priorRound.requestId)?ch.binding.sshme.projectReadRelation(task):undefined);
    const same=hint!==undefined&&currentInput()&&hint===pinned;
    if(!same||mode!=='control'||!prior&&priorRound.preparing)stopPersonal();
    if(same&&mode!=='control'&&ch.binding.sshme){
     // Revoke the live grant now. Only a successfully persisted restriction
     // can authorize a fresh login on a subsequent native goal turn.
     priorRound.personalRelation=hint;
     priorRound.narrowing=ch.binding.sshme.restrictInput(task,priorRound.requestId,pinned,hint,mode).then(Boolean,()=>false);
    }
   }
   if(!personal&&(!prior||plain)){
    // A steer cannot add personal access to an existing native request.
    // An associated Work already owns an exact, optionally unused proof.
    if(continuation){
     if(!priorRound.work||!priorRound.preparePersonal)throw Error('sshme_confirmation_required');
     priorRound.recheckAttachment=await ch.binding.sshme!.mergeAssociation(task,priorRound.requestId,requestId,desktopLimit(text));
    }else if(!plain&&(priorRound.preparePersonal||priorRound.preparing))throw Error('sshme_confirmation_required');
    const limit=desktopLimit(text);
    for(const item of priorRound.resources.values())if(item.origin!=='sshme'&&item.desktop)item.checkLimit=true;
    if(priorRound.work&&ch.binding.manager&&limit!=='control'){
     priorRound.desktopRestricted=true;
     for(const item of priorRound.resources.values())
      if(item.origin!=='sshme')void this.detachDesktop(ch,item);
     if(!await ch.binding.manager.desktopLimit(key(scope,task),limit,false).catch(unavailableDesktopLimit))
      priorRound.desktopStopped=true;
     if(ch.turn!==priorRound||priorRound.settling)throw Error('target_changed');
    }
    return false;
   }
   const target=prior?.target;
   const valid=()=>ch.turn===priorRound&&this.channels.get(key(scope,task))===ch&&
    !priorRound?.settling&&!prior?.cancel.signal.aborted;
   if(!personal&&!continuation)throw Error('sshme_confirmation_required');
   if(!prior||target?.purpose!=='sshme'||!valid()||!await ch.binding.current()||!await target.valid())throw Error('target_changed');
   const checked=await ch.binding.sshme?.assistance(task,text,requestId,images,true,desktopLimit(text));
   if(!checked?.assistanceMode||targetId(checked)!==targetId(target)||!valid()||
      !await checked.valid()||!await target.valid()||!valid())throw Error('target_changed');
   priorRound.recheckAttachment=mergeUploadChecks(priorRound.recheckAttachment,checked.recheckAttachment);
   const mode=checked.assistanceMode;
   if(/^(停止|停下|别动了|暂停|stop|pause)[。！! ]*$/i.test(text.trim()))this.retire(ch,priorRound,prior);
   else if(prior.desktop&&mode!==prior.desktopMode){
    // A stricter instruction must retire the broader desktop immediately.
    // A later turn will acquire its own provider in the narrower mode.
    void this.detachDesktop(ch,prior);
   }
   return personal;
  }
  this.end(scope,task);
  const version=ch.version,b=ch.binding;
  await this.stopping.get(key(scope,task));
  // An unconfirmed display stop blocks the GUI and maintenance, not an
  // independent command. A failed safety read or revocation blocks both.
  const {row,unknown}=await this.readSafety(scope,task);
  if(row.revoked||unknown){
   if(temporary||personal||continuation)throw Error('Tool access revoked or unknown');
   return;
  }
  if(ch.version!==version||this.channels.get(key(scope,task))!==ch)throw Error('turn_changed');
  if(b.assistanceOnly&&!personal&&!continuation)return;
  if(!requestId||!await b.current()){
   if(temporary)throw Error('temporary_target_expired');
   if(personal||continuation)throw Error('SSH assistance request expired');
   return;
  }
  if(ch.version!==version||this.channels.get(key(scope,task))!==ch)throw Error('turn_changed');
  if(borrowed&&(b.assistanceOnly||!b.manager))throw Error('SSH assistance is unavailable');
  const relation=currentInput()?hint:undefined;
  const association=optional?b.sshme?.associationPin(task,requestId):undefined;
  if(optional&&!association)throw Error('target_changed');
  // A Work can name a saved machine after its first dedicated operation.
  // Record the round from the start so discovery order never changes receipts.
  const round:Turn={id:randomUUID(),requestId,work:!b.assistanceOnly&&!personalOnly,
   personalRequest:borrowed?'test':personal?'assist':undefined,personalRelation:relation,
   recheckAttachment:association?.recheck,
   projectReadRelation:currentInput()||!admitted?projectReadRelation:undefined,
   resources:new Map(),initializing:true,targetVersion,permissionVersion};
  ch.turn=round;
  // A legacy queued association may authenticate the text alone after
  // logout. Allow that delivery without recreating any managed authority.
  if(round.work&&!personal&&!temporary&&b.requireInputSnapshot&&!currentInput()){
   round.preparationFailure='binding_changed';
   round.initializing=false;
   return false;
  }
  const policy=this.policy.snapshot();
  if(row.unknown)policy.desktop=false;
  this.turnPolicy.set(round,policy);
  const prepare=async()=>{
   if(ch.turn!==round||round.settling||!await b.current()||ch.turn!==round)throw Error('turn_changed');
   if(relation){
    const verified=await b.sshme?.relationVersion(task);
    if(verified!==relation||!currentInput()||ch.turn!==round||round.settling||round.personalStopped)return;
   }
   const confirmed=relation?undefined:await b.sshme?.assistance(task,text,requestId,images,false,desktopLimit(text));
   const selected=relation?await b.sshme?.workInput(task,requestId,relation,desktopLimit(text)):confirmed;
   if(relation&&!selected)return;
   if(!selected||selected.purpose!=='sshme')throw Error('SSH assistance request expired');
   if(personal)round.recheckAttachment=confirmed?.recheckAttachment;
   try{await this.bindResource(ch,round,'sshme',selected,text);}
   catch(error){selected.endPersonalTurn?.();throw error;}
  };
  try{
   if(personal)await prepare();
   else if(optional||relation)round.preparePersonal=prepare;
   if(round.work){
    const stores=b.projectIdentity?b.sshme?.connectionStores(task,b.projectIdentity,b.projectId):undefined;
    const store=stores?.[0].store;
    // Embedded callers can deliver directly. Host input must carry the
    // version pinned before acceptance, including delayed queue delivery.
    round.connectionEpoch=currentInput()?input?.connections:!b.requireInputSnapshot&&!admitted&&stores?connectionEpoch(stores):undefined;
    round.projectEpoch=personal&&!borrowed?b.sshme?.projectVersion(task):input?input.projectEpoch:b.sshme?.projectVersion?.(task);
    round.queuedTarget=queuedTarget;
    const prompt=personal?'':text;
    const mode=desktopLimit(prompt);
    const release=!automatedConversationRequest(requestId)&&/^(解除(?:只读|后台|桌面操作)限制|恢复前台控制|allow foreground control)[。！! ]*$/i.test(prompt.trim());
    // Explicit restrictions are durable even if no GUI is ever requested.
    const restrict=relation??association?.relation;
    if(restrict&&mode!=='control'){
     const applied=await b.sshme?.restrictInput(task,requestId,relation,restrict,mode).catch(()=>undefined);
     if(!applied||relation&&!currentInput())round.personalStopped=true;
    }
    if(b.manager&&(mode!=='control'||release))
     await b.manager.desktopLimit(key(scope,task),mode,release).catch(()=>{round.desktopStopped=true;});
    await this.prepareWork(ch,round,prompt);
    if(temporary){
     const generation=b.temporaryGeneration?await b.temporaryGeneration():b.generation;
     if(!generation||ch.turn!==round)throw Error('temporary_target_expired');
     const current=()=>ch.turn===round&&!round.settling&&ch.inputs===pending;
     const targets=await this.temporary.claim(scope,task,generation,text,requestId,b.manager!,images,
      store&&b.projectIdentity?{connections:store,project:b.projectIdentity,current}:undefined);
     if(!current()){
      for(const {target} of targets)target.endPersonalTurn();
      throw Error('temporary_target_expired');
     }
     // An older queued addition may only publish its own verified rows. It
     // cannot upgrade the input to a different connection set mid-flight.
     const saved=targets.find(row=>row.saved)?.saved;
     if(saved&&round.connectionEpoch?.conversation===saved.previous)
      round.connectionEpoch={...round.connectionEpoch,conversation:saved.epoch};
     round.temporary=targets.map(({key})=>key);
     for(const row of targets){
      let origin:Origin=row.key;
      if(row.saved){
       origin=row.saved.key;
       (round.aliases??=new Map()).set(row.key,origin);
      }
      await this.bindResource(ch,round,origin,row.target);
     }
    }
   }
   if(ch.turn!==round||personal&&!round.resources.has('sshme'))throw Error('turn_changed');
   round.initializing=false;
   return personal;
  }catch(error){
   if(ch.turn===round)this.end(scope,task);
   throw error;
  }
 }
 private async prepareWork(ch:Channel,round:Turn,prompt?:string){
  const b=ch.binding,{task}=b,{requestId,targetVersion,queuedTarget,projectEpoch}=round;
  round.prepareProject=deferred(async()=>{
   try{round.project=await b.sshme?.projectSource?.(task,requestId,b.workspace);}
   catch{round.projectUnknown=true;}
   if(projectEpoch===null||projectEpoch!==b.sshme?.projectVersion?.(task))round.projectUnknown=true;
  });
  round.prepareTesting=deferred(async()=>{
   let invalid=false;
   if(targetVersion!==b.manager?.targetVersion)throw Error('target_changed');
   const selected=await b.manager?.boundTarget(task).catch(()=>{invalid=true;return undefined;});
   if(targetVersion!==b.manager?.targetVersion||selected&&selected.purpose!=='testing')throw Error('target_changed');
   if(queuedTarget!==undefined&&queuedTarget!==(invalid?'invalid-testing-config':selected?.revision??'none'))throw Error('target_changed');
   if(ch.turn!==round||round.settling)throw Error('turn_changed');
   if(ch.notice?.target!==targetId(selected))delete ch.notice;
   await this.bindResource(ch,round,'testing',selected,prompt,invalid);
  });
  // Durable queue promotions retain their pre-delivery pin. Legacy
  // embedded controllers without a version must bind synchronously.
  if(queuedTarget!==undefined||targetVersion===undefined)await round.prepareTesting();
 }
 continueGoal(scope:string,task:string,requestId:string){
  const id=key(scope,task),ch=this.channels.get(id),saved=ch?.continuation;
  if(!ch||!saved||saved.requestId!==requestId||saved.generation!==ch.binding.generation||
     this.handoffs.has(id)||ch.binding.assistanceOnly)return;
  this.end(scope,task);
  const {policy,generation,...pins}=saved;
  const round:Turn={...pins,id:randomUUID(),work:true,initializing:true,resources:new Map()};
  ch.turn=round;
  this.turnPolicy.set(round,policy);
  const current=()=>ch.turn===round&&!round.preparationFailure&&!round.settling&&ch.binding.generation===generation;
  round.ready=(async()=>{
   await this.stopping.get(id);
   const {row,unknown}=await this.readSafety(scope,task);
   if(unknown||row.revoked||!current()||!await ch.binding.current()||!current()){
    round.preparationFailure='binding_changed';
    return;
   }
   if(row.unknown)policy.desktop=false;
   const relation=round.personalRelation,manager=ch.binding.sshme;
   if(manager&&relation)round.preparePersonal=async()=>{
    if(round.narrowing&&!await round.narrowing)return;
    if(await manager.relationVersion(task)!==relation||!current()||round.personalStopped)return;
    if(round.recheckAttachment){
     await round.recheckAttachment().catch(()=>{throw Error('协助附件已变更或上传凭据已过期，请重新上传');});
     if(!current()||round.personalStopped||round.preparationFailure)return;
    }
    const selected=await manager.workInput(task,requestId,relation,'control');
    if(!selected)return;
    try{await this.bindResource(ch,round,'sshme',selected);}
    catch(error){selected.endPersonalTurn?.();throw error;}
   };
   await this.prepareWork(ch,round);
  })().catch(()=>{round.preparationFailure='turn_preparation_failed';}).finally(()=>{round.initializing=false;});
 }
 private async preparePersonal(round:Turn){
  const prepare=round.preparePersonal;
  if(prepare){
   delete round.preparePersonal;
   round.preparing=prepare().catch(error=>{
    round.personalFailure=error instanceof Error&&error.message==='协助附件已变更或上传凭据已过期，请重新上传'
     ?'sshme_attachment_changed':'sshme_preparation_failed';
   });
  }
  await round.preparing;
 }
 private async bindResource(ch:Channel,round:Turn,origin:Origin,selected:Target|undefined,text?:string,invalidTestingConfig=false){
   const b=ch.binding,{scope,task}=b,{requestId}=round;
   // R16's independent ('saved') domain uses withConnection. A native
   // handoff has no saved row, personal relationship or testing lease.
   const personal=origin==='sshme',saved=isSavedKey(origin)||selected?.nativeDesktop,dedicated=origin==='testing';
   const purpose=saved?'saved':selected?.purpose,assistance=selected?.assistanceGrant;
   const testAllowed=async()=>!selected?.nativeDesktop||!nativeDesktopTesting(round)||
    selected.nativeDesktop==='test'&&!!b.manager&&!await b.manager.testingRestriction(task,'personal');
   if(personal&&(!await selected?.valid()||!await b.current()))throw Error('SSH assistance request expired');
   if(ch.turn!==round||round.preparationFailure||round.settling||personal&&round.personalStopped||round.resources.has(origin))throw Error('turn_changed');
   const turn:Resource={id:randomUUID(),origin,cancel:new AbortController(),target:selected,invalidTestingConfig,
    get reports(){return dedicated?ch.provider?.reports:undefined;}};
   round.resources.set(origin,turn);
   turn.prepareDesktop=deferred(async()=>{
    const active=()=>ch.turn===round&&!round.preparationFailure&&!round.settling&&round.resources.get(origin)===turn&&
     (personal?!round.personalStopped:!round.desktopStopped&&!round.desktopRestricted&&(!dedicated||round.permissionVersion===b.manager?.permissionVersion));
    const policy=this.permissions(round);
    const platforms=ch.provider?.targetPlatforms;
    if(!active()||!policy.desktop||!ch.provider||!selected||!purpose||
       (platforms&&dedicated?!platforms.has(selected.platform):!selected.windows||platforms&&!platforms.has('windows'))||
       !dedicated&&!personal&&(!saved||!ch.provider.savedWindows||!selected.validLogin))return;
    const mode=ch.provider.viewOnly?'view':personal?(selected.assistanceMode??(text?desktopLimit(text):'view')):
     b.manager?await b.manager.desktopLimit(key(scope,task),'control',false).catch(unavailableDesktopLimit):'view';
    if(!active()||!mode)return;
    const grant=personal?assistance:saved?{id:origin,revision:selected.revision,current:selected.valid}:
     await b.manager?.desktopPermission();
    if(!active())return;
    const runnerRoot=personal?assistance?.runnerRoot:saved?selected.runner.stateRoot:b.manager?.root;
    const documentOwner=dedicated&&grant&&grant.revision===selected.revision?JSON.stringify([grant.id,grant.revision]):undefined;
    if(dedicated&&ch.document?.owner!==documentOwner)delete ch.document;
    if(!grant||selected.revision!==grant.revision||!runnerRoot)return;
    if(text&&/^(停止|停下|别动了|暂停|stop|pause)[。！! ]*$/i.test(text.trim()))return;
    turn.desktopMode=mode;
    turn.documentOwner=documentOwner;
    if(documentOwner&&selected.windows&&text&&!automatedConversationRequest(requestId)){
     const path=documentPath(text);
     if(path&&ch.document?.spec.path!==path)ch.document={owner:documentOwner,spec:{path}};
     else if(!path&&/(?:[a-z]:[\\/]|\\\\)/i.test(text))delete ch.document;
    }
    turn.desktopCancel=new AbortController();
    const signal=AbortSignal.any([turn.cancel.signal,turn.desktopCancel.signal]);
    const attached=()=>ch.turn===round&&!round.preparationFailure&&!needsChoice(round,turn)&&round.resources.get(origin)===turn&&!signal.aborted;
    const valid=async()=>attached()&&(!saved||active()&&ch.provider?.savedWindows===true)&&await b.current()&&
     await selected.valid()&&(grant.current===selected.valid||await grant.current())&&
     (!personal||round.personalRequest!=='test'||!!b.manager&&!await b.manager.testingRestriction(task,'personal'))&&attached()&&
     this.desktopAllowed(ch,round)&&await testAllowed()&&attached();
    const lease=(leaseId:string)=>{
     let stopped=false;
     const current=async()=>!stopped&&await valid()&&!stopped;
     const binding:DesktopBinding={scope:desktopScope(scope),task,generation:b.generation,engine:b.engine,
      runtimeId:ch.runtimeId,turn:leaseId,images:ch.client?.images===true,
      target:{purpose,alias:selected.alias,revision:selected.revision},
      signal,current};
     authorize(binding,{purpose,runnerRoot,grantId:grant.id,platform:selected.platform==='wsl'?undefined:selected.platform,
      mode,nativeDesktop:selected.nativeDesktop?true:undefined,current,stopped:()=>{stopped=true;},
      withConnection:async(open,attempt)=>{
       const connectionSignal=attempt?AbortSignal.any([signal,attempt]):signal;
       const check={signal:connectionSignal,current:async()=>!connectionSignal.aborted&&await current()&&!connectionSignal.aborted};
       if(!await check.current())throw Error('binding_changed');
       // Do not hold the runner's serialization queue across network I/O.
       // Recheck the turn after reading credentials and pass only routing fields.
       const connection=await selected.withConnection(({host,username,port,platform},knownHosts,password)=>
        ({target:{host,username,port,platform},knownHosts,password}),check);
       if(!await check.current())throw Error('binding_changed');
       return open(connection.target,connection.knownHosts,connection.password);
      },
      saveTarget:!dedicated?undefined:async()=>await current()&&ch.document?.owner===documentOwner?ch.document?.spec:undefined});
     return binding;
    };
    const provider=ch.provider;
    turn.installDesktop=()=>{
     // Keep the request/operation fence but isolate a late withdrawal
     // from the next provider's journal record.
     const leaseId=turn.desktop?randomUUID():turn.id;
     if(provider instanceof DesktopReleases){
      try{turn.lease=provider.acquire(desktopScope(scope),task);}
      catch{policy.desktop=false;return;}
      if(!turn.lease)return;
     }
     const root=b.manager?.root??b.sshme?.root,generation=b.generation,identity=targetId(selected);
     const desktopRequest=round.work?JSON.stringify([requestId,origin]):requestId;
     const desktop=new DesktopTurn(turn.lease?.provider??provider,lease(leaseId),mode,desktopRequest,async()=>{
      if(!await valid()||round.settling||dedicated&&ch.document?.owner!==documentOwner)return;
      delete turn.frame;
      return lease(leaseId);
     },turn.lease?.refs,{
      notSent:async operationId=>{
       if(root)await settleOperation({root,scope,task,generation,engine:b.engine,requestId},operationId,
        {status:'refused',dispatch:'not_sent'});
      },
      hold:(operationId,release)=>{
       const pins=this.pendingDesktop.get(operationId)??new Set();
       pins.add(release);this.pendingDesktop.set(operationId,pins);
      },
      confirm:async receipt=>{
       if(!root||!await reconcileDesktop(root,scope,task,generation,b.engine,identity,receipt))return;
       const pins=this.pendingDesktop.get(receipt.operationId);
       if(pins){for(const release of pins)release();this.pendingDesktop.delete(receipt.operationId);}
      }
     });
     // The Provider generates this private query for previously registered
     // PIDs only. A model's runner.exec output never establishes ownership.
     if(dedicated&&selected.windows&&selected.runner&&!selected.blocked){
      const runner=selected.runner;
      desktop.setCommandProbe(async command=>{
       if(!await valid())return;
       const deadline=AbortSignal.any([signal,AbortSignal.timeout(8000)]);
       const result=await runner.run({kind:'exec',workdir:'login',environment:'windows',command,signal:deadline});
       if(result.code!==0||deadline.aborted||!await valid())return;
       return JSON.parse(result.stdout);
      });
     }
     return desktop;
    };
    turn.desktop=turn.installDesktop();
   });
   if(dedicated&&round.targetVersion===undefined)await turn.prepareDesktop();
 }
 // Native profile preparation can yield while credentials or attachments
 // are replaced. Check the exact request again before passing its input on.
 async confirmDelivery(scope:string,task:string,requestId:string,queuedTarget?:string){
  const ch=this.channels.get(key(scope,task)),round=ch?.turn;
  const selected=round?.resources.get('sshme')?.target;
  if(!ch||!round||round.requestId!==requestId||!selected?.confirmDelivery)throw Error('target_changed');
  if(queuedTarget!==undefined){
   const actual=await ch.binding.manager?.boundTarget(task).then(t=>t?.revision??'none',()=> 'invalid-testing-config');
   if(actual!==queuedTarget)throw Error('target_changed');
  }
  await selected.confirmDelivery();
  if(!await ch.binding.current()||ch.turn!==round||round.settling||
     round.resources.get('sshme')?.target!==selected)throw Error('turn_changed');
 }
 // Host-only observation. Does not open a provider, create a ledger or
 // exercise the handle again. A new task or account cannot inherit a receipt.
 async operation(scope:string,task:string,operationId:string){
  const ch=this.channels.get(key(scope,task)),turn=ch?.turn;
  if(!ch||!turn||turn.preparationFailure)return;
  const root=ch.binding.manager?.root??ch.binding.sshme?.root;
  if(!root||!await ch.binding.current())return;
  const receipt=await readOperation(root,scope,task,turn.requestId,operationId);
  if(this.channels.get(key(scope,task))===ch&&ch.turn===turn&&!turn.preparationFailure)return receipt;
 }
 private async savedTargets<T>(ch:Channel,round:Turn,read:(rows:(ConnectionStore&{row:SavedConnection})[])=>T):Promise<T>{
  const {manager,sshme,projectIdentity,task,projectId,assistanceOnly}=ch.binding;
  if(!manager||!sshme||!projectIdentity||!round.connectionEpoch||assistanceOnly)return read([]);
  const stores=sshme.connectionStores(task,projectIdentity,projectId);
  const groups=await Promise.all(stores.map(async entry=>({
   entry,rows:(await entry.store.snapshot(entry.project)).rows
  })));
  const open=()=>ch.turn===round&&!round.settling&&!round.needsChoice;
  if(!open()||!await ch.binding.current()||!open()||!round.connectionEpoch)return read([]);
  // No await between this final fence and returning metadata or binding a handle.
  const pinned=round.connectionEpoch;
  const own=new Set(round.aliases?.values());
  return read(groups.flatMap(({entry,rows})=>rows
   .filter(r=>entry.store.visible(r,pinned[entry.scope])||entry.scope==='conversation'&&own.has(r.target))
   .map(row=>({...entry,row}))));
 }
 private prepareSaved(ch:Channel,round:Turn,origin:SavedKey){
  return this.savedTargets(ch,round,rows=>{
   const record=rows.find(({row})=>row.target===origin);
   if(!record||round.resources.has(origin))return;
   const target=this.temporary.saved(ch.binding.task,ch.binding.manager!,record.store,record.project,record.row);
   return this.bindResource(ch,round,origin,target);
  });
 }
 private targetStores(ch:Channel,round:Turn){
  const {sshme,task,projectIdentity,projectId}=ch.binding;
  return round.work&&round.connectionEpoch&&sshme&&projectIdentity?
   sshme.connectionStores(task,projectIdentity,projectId):undefined;
 }
 // Normal discovery and recovery must agree on one machine. A lock
 // supersedes resolved history, never an unresolved operation.
 private resolveTestChoice(round:Turn,selected:ReturnType<typeof chosenTest>,work?:WorkReference){
  if(selected.locked?.target)return {origin:selected.locked.target,selection:selected.borrowed?'borrow' as const:'conversation' as const,
   expectedBinding:selected.locked.binding};
  if(round.projectUnknown||work&&(!selected.after||(work.at??0)>selected.after))return;
  // A bound project is evidence of suitability. A login for logs is not.
  if(!selected.after&&round.project)return {origin:'sshme' as const,selection:'sshme' as const};
  const fallback=selected.fallback;
  return {origin:fallback?.target??'testing',selection:fallback?.scope??'dedicated_default',expectedBinding:fallback?.binding} as const;
 }
 // Separate read-only Host channel. No ToolRegistry lookup, provider load,
 // new operation, bulk inventory or credential export, even on a cold client.
 async workStatus(req:IncomingMessage,res:ServerResponse){
  const denied=(reason:string)=>json(res,200,{status:'refused',reason,gui:false,canReplay:false});
  try{
   const auth=req.headers.authorization;
   const ch=auth?.startsWith('Bearer ')?this.statusReaders.get(auth.slice(7)):undefined;
   const round=ch?.turn;
   if(req.method!=='POST'||!ch||!round?.work)return denied('expired_session');
   const input=await readJson(req,512,3000);
   if(!object(input)||Object.keys(input).some(k=>!['origin','operationId','intent','job','platform'].includes(k)))return denied('invalid_request');
   const {origin,operationId,platform,job}=input;
   const intent=input.intent==='test'||origin==='testing'?'test':origin==='sshme'?'assist':'maintain';
   if(origin!=='testing'&&origin!=='sshme'&&!isSavedKey(origin)||
      input.intent!==undefined&&input.intent!=='test'||intent!=='test'&&(platform!==undefined||job!==undefined)||
      platform!==undefined&&platform!=='windows'&&platform!=='linux'||
      job!==undefined&&(typeof job!=='string'||!/^[a-zA-Z0-9_.-]{1,48}$/.test(job))||
      operationId!==undefined&&(typeof operationId!=='string'||!/^[a-f0-9-]{36}$/.test(operationId)))return denied('invalid_request');
   const b=ch.binding,{task,scope,manager,engine,generation,projectIdentity}=b;
   const open=()=>ch.turn===round&&!round.initializing&&!round.preparationFailure&&!round.settling&&
    !round.needsChoice&&this.permissions(round).inspect&&!this.handoffs.has(key(scope,task));
   const current=async()=>open()&&await b.current()&&open();
   if(round.ready)await round.ready;
   if(!await current())return denied('binding_changed');
   const root=manager?.root??b.sshme?.root;
   if(!root)return denied('target_unavailable');
   await round.prepareProject?.();
   if(!open()||round.projectUnknown)return denied('project_source_unverified');
   const {row,unknown}=await this.readSafety(scope,task,root);
   if(unknown||row.revoked||row.revoking||row.inFlight||!open())return denied('receipt_unavailable');
   const revision=row.revision;
   const ctx={root,scope,task,generation,engine,projectIdentity,projectRevision:round.project?.revision};
   const pending=row.unresolved?await pendingWork(ctx,row.unresolved,operationId).catch(()=>undefined):[];
   if(!pending)return denied('receipt_unavailable');
   const original=pending.find(r=>r.origin===origin&&(!operationId||r.pending===operationId));
   if(operationId&&!original&&pending.some(r=>r.pending===operationId))return denied('receipt_unavailable');
   const reconcile=(ref:typeof pending[number])=>json(res,200,{...ref.start,status:'refused',reason:'reconcile_required',origin,operationId:ref.pending,
    workRef:ref.workRef,dispatch:'unknown',canReplay:false,gui:false,
    next:'Check only the original operation on the original machine. Never repeat it or switch targets.'});
   // A fresh native turn intentionally starts without device resources.
   // Inspect the pinned relationship without claiming this turn's login.
   let personal:Awaited<ReturnType<RunnerManager['personalReceiptRoute']>>;
   if((origin==='sshme'||!operationId&&!original)&&!round.resources.has('sshme')&&pending.some(r=>r.origin==='sshme')){
    if(!round.personalRelation||round.personalStopped||round.personalFailure||
       round.narrowing&&!await round.narrowing)return denied('receipt_unavailable');
    personal=await b.sshme?.personalReceiptRoute(task,round.personalRelation).catch(()=>undefined);
    if(!personal||!await current()||!personal.current()||row.revision!==revision)return denied('receipt_unavailable');
    if(origin==='sshme'){
     if(!original)return denied('receipt_unavailable');
     if(!sameWorkTarget(ctx,targetId(personal),original))return denied('target_changed');
     return reconcile(original);
    }
   }
   let purpose:TestPlatform|undefined=platform;
   let expectedBinding:string|undefined,history:WorkReference|undefined;
   let sameChoice:(()=>Promise<boolean>)|undefined;
   // A receipt is read against its original machine, even if a later
   // selection changed. A fresh test must still resolve to that machine.
   if(intent==='test'&&!original&&!operationId){
    if(round.temporary||remoteInput(round.requestId).singleUse||round.personalRequest==='test')return denied('target_changed');
    const stores=this.targetStores(ch,round);
    if(!manager||!stores)return denied('selection_unavailable');
    const targets=await readTargets(stores);
    const known=platform&&chosenTest(targets,platform,job);
    const choices=await findHistory(ctx,{intent,job,platform,after:known?.after});
    if(choices.length>1)return denied('ambiguous_work');
    if(choices[0]?.pending)return denied('reconcile_required');
    purpose=testPurpose(platform,choices[0]);
    const selected=known??chosenTest(targets,purpose,job);
    if(!purpose&&needsTestPlatform(targets,selected,job))return denied('ambiguous_work');
    if(!job&&targets[0].choices.some(c=>c.job&&c.platform===purpose))return denied('ambiguous_work');
    const native=independentChoice(selected);
    if(native&&origin==='testing'&&await current())return json(res,200,native);
    if(native)return denied('target_changed');
    const resolved=this.resolveTestChoice(round,selected,choices[0]);
    if(!resolved)history=choices[0];
    const route=selectRoute(round,{intent,origin:resolved?.origin},history);
    if('reason' in route||route.origin!==origin)return denied('target_changed');
    expectedBinding=resolved?.expectedBinding;
    const version=choiceVersion(targets),pins=round.connectionEpoch;
    sameChoice=async()=>choiceVersion(await readTargets(stores))===version&&!!pins&&pins===round.connectionEpoch;
   }
   if(origin==='testing'){
    await round.prepareTesting?.();
   }else if(origin==='sshme'){
    if(round.personalStopped||round.personalRequest==='test')return denied('target_changed');
    await this.preparePersonal(round);
    if(round.personalFailure)return denied(round.personalFailure);
   }else if(!round.resources.has(origin))await this.prepareSaved(ch,round,origin);
   const item=round.resources.get(origin),t=item?.target;
   if(!item||!t)return denied(origin==='sshme'?'sshme_input_not_associated':'target_unavailable');
   if(expectedBinding&&choiceBinding(targetId(t))!==expectedBinding||history&&!sameWorkTarget(ctx,targetId(t),history))
    return denied('target_changed');
   if(intent==='test'&&round.project&&(origin!=='sshme'||t.revision!==round.project.revision||t.runner.workdir!==round.project.workdir))
    return denied('project_connection_unavailable');
   if(purpose==='windows'&&!t.windows||purpose==='linux'&&t.platform==='macos')return denied('unsupported_environment');
   const valid=async()=>await current()&&await (intent==='maintain'?t.validLogin?.():t.valid())&&
    (origin!=='sshme'||intent!=='test'||!!manager&&!await manager.testingRestriction(task,'personal'))&&
    round.resources.get(origin)===item&&!item.cancel.signal.aborted&&open();
   const issue=intent==='test'?await manager?.testingRestriction(task,origin==='testing'?'dedicated':'personal',t.revision):undefined;
   if(issue)return denied(issue);
   if(!await valid())return denied('target_changed');
   const unchanged=async()=>await valid()&&row.revision===revision;
   if(original){
    if(!sameWorkTarget(ctx,targetId(t),original))return denied('target_changed');
    if(!await unchanged())return denied('binding_changed');
    return reconcile(original);
   }
   if(operationId){
    const receipt=await readOperation(root,scope,task,round.requestId,operationId);
    if(!receipt||!('origin' in receipt)||receipt.origin!==origin||!await unchanged())return denied('receipt_unavailable');
    return json(res,200,{...receipt,gui:false,next:'Receipt only. Never replay this action.'});
   }
   const route=t.nativeRoute?.();
   if(!route)return denied('binding_changed');
   const pendingHosts=new Set<string>();
   // Rebinding or renaming the first login is not a second destination.
   // Compare only Host-bound routes. Never request personal consent just
   // to classify an unrelated machine or reload an old credential.
   for(const other of pending){
    if(other.origin==='testing')await round.prepareTesting?.();
    else if(isSavedKey(other.origin)&&!round.resources.has(other.origin))await this.prepareSaved(ch,round,other.origin);
    const previous=other.origin==='sshme'&&personal?personal:round.resources.get(other.origin)?.target;
    const priorHost=previous&&('host' in previous?previous.host:previous.nativeRoute?.().host);
    if(!previous||!priorHost||!sameWorkTarget(ctx,targetId(previous),other))return denied('receipt_unavailable');
    if(priorHost.toLowerCase()===route.host.toLowerCase())return denied('reconcile_required');
    pendingHosts.add(priorHost);
   }
   const {host,username,port}=route;
   const pinned=intent==='test'&&!route.managed?await testAddress(route):undefined;
   const address=pendingHosts.size?await independentAddress(host,pendingHosts,pinned):pinned;
   if(sameChoice&&!await sameChoice()||!await unchanged()||personal&&!personal.current())return denied('binding_changed');
   if(route.managed)return json(res,200,{status:'refused',reason:'managed_login_only',origin,intent,gui:false,canReplay:false,
    next:'Keep the managed login. Report the blocker unless a separate login is already authorized for this machine. Never assume the Host username, read settings credentials or ask for them again.'});
   return json(res,200,{status:'observed',origin,intent,alias:t.alias,host,username,port,address,
    login:'independent_required',gui:false,canReplay:false,
    next:'Use the normal entry when available. Only with an independent authorized login, use native SSH, SCP or SFTP on this exact target for a new or confirmed unsent operation. Never replay unknown work or use shell GUI input. '+
     (address?'Pin the checked address and keep the original host key identity. ':'')+
     (intent==='test'?'':'Maintenance and files only. No project tests.')});
  }catch(error){
   const message=error instanceof Error?error.message:'';
   return denied(['local_target','runner_offline','target_changed','testing_policy_unknown','receipt_unavailable','reconcile_required'].includes(message)?message:'status_unavailable');
  }
 }
 async handle(req:IncomingMessage,res:ServerResponse){
  try{
   const auth=req.headers.authorization;
   const ch=auth?.startsWith('Bearer ')?this.sessions.get(auth.slice(7)):undefined;
   const round=ch?.turn;
   if(ch&&this.state(ch.binding.scope,ch.binding.task).revoked)
    return json(res,200,{...refused('permission_revoked'),matches:[]});
   if(req.method!=='POST'||req.url!=='/coffee-tools'||!ch||!round)return json(res,403,refused('expired_session'));
   if(round.ready)await round.ready;
   if(ch.turn!==round||round.initializing||round.settling)return json(res,403,refused('expired_session'));
   if(round.preparationFailure)return json(res,200,{...refused(round.preparationFailure),matches:[],connections:[]});
   const {tool,args,callId,supportsImages,modelKey,clientInstance}=await readJson(req,65536,5000);
   // Codex metadata comes only from the app-server callback. The Pi
   // extension reads its active model outside model-supplied arguments.
   if(tool!=='desktop.ssh'&&ch.binding.engine==='pi'&&!ch.binding.assistanceOnly){
    const key=typeof modelKey==='string'&&/^[a-f0-9]{64}$/.test(modelKey)?modelKey:undefined;
    const images=supportsImages===true&&key!==undefined;
    if(!ch.client||ch.client.images!==images||ch.client.modelKey!==key){
     changeClient(ch,{ready:true,images,modelKey:key});
    }
   }
   const client=ch.client;
   if(client?.ready===false)return json(res,200,{...refused('coffee_client_incomplete'),matches:[]});
   if(clientInstance!==undefined&&(ch.binding.engine!=='codex'||typeof clientInstance!=='string'||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(clientInstance)))return json(res,400,refused('invalid_request'));
   if(callId!==undefined&&(typeof callId!=='string'||!/^[a-f0-9]{64}$/.test(callId)))return json(res,400,refused('invalid_request'));
   const {scope,task,generation,engine,manager,sshme}=ch.binding;
   const open=()=>ch.turn===round&&!round.preparationFailure&&!round.settling;
   if(!open()||!await ch.binding.current()||!open())return json(res,200,{...refused('binding_changed'),matches:[]});
   const personalFailure=async(stale=false)=>{
    let live;
    try{live=await sshme?.hasLiveWorkSession?.(task);}
    catch(error){
     if(error instanceof UnconfirmedAssistanceRevocation)return {...refused('sshme_revocation_pending'),matches:[],
      next:'Personal access is blocked. Restore storage writes and confirm revocation before restarting the Host.'};
     round.personalFailure='sshme_preparation_failed';
    }
    if(!open())return {...refused('binding_changed'),matches:[]};
    if(live===false||!live&&!round.personalFailure)return personalRequired();
    if(stale)return {...refused('stale_handle'),matches:[],
     next:'Search again with origin=sshme for this turn. Do not reuse the old handle or replay any action.'};
    const reason=round.personalFailure??'sshme_input_not_associated';
    return {...refused(reason),matches:[],next:reason==='sshme_attachment_changed'
     ?'The attachment changed. Ask for a fresh upload, not a new connection.'
     :'The connection is active but this input cannot use it. Do not request new credentials, retry this input or substitute a target.'};
   };
   const root=manager?.root??sshme?.root;
   const context=root&&!ch.binding.assistanceOnly?{root,scope,task,generation,engine,projectIdentity:ch.binding.projectIdentity,
    get projectRevision(){return round.project?.revision;}}:undefined;
   let job:string|undefined,borrowId:string|undefined;
   let equivalent:Active['equivalent'];
   let turn:Resource,work:WorkReference|undefined,route:WorkRoute,selectedBy:Active['selectedBy'];
   if(tool==='desktop.ssh'||tool==='search'&&args?.query==='desktop.ssh'){
    const decline=(reason:string)=>json(res,200,{...refused(reason),matches:[]});
    if(!open()||!await ch.binding.current()||!open())return decline('binding_changed');
    if(round.desktopStopped||round.desktopRestricted||!this.permissions(round).desktop)
     return decline('desktop_not_authorized');
    if(!manager||!round.work||ch.binding.assistanceOnly||!ch.provider?.savedWindows||!this.desktopAllowed(ch,round))
     return decline('desktop_unavailable');
    if(tool==='search'){
     if(!object(args)||Object.keys(args).some(k=>!['query','intent','platform','limit'].includes(k))||
        args.intent!==undefined&&args.intent!=='assist'&&args.intent!=='test'||
        args.platform!==undefined&&args.platform!=='windows'||
        args.limit!==undefined&&(!Number.isInteger(args.limit)||Number(args.limit)<1||Number(args.limit)>5))
      return decline('invalid_query');
     if(args.intent==='test')round.nativeDesktopTest=true;
     const testing=nativeDesktopTesting(round);
     const issue=testing?await manager.testingRestriction(task,'personal'):undefined;
     if(issue)return decline(issue);
     if(!open())return decline('binding_changed');
     return json(res,200,{status:'observed',name:'desktop.ssh',available:true,dispatch:'not_sent',
      next:'Run this local login helper in the shell for the same trusted Windows SSH endpoint. It only prepares credentials for Computer Use and sends no GUI input. '+
       '"$PI_COFFEE_WORK_NODE" "$PI_COFFEE_DESKTOP_LOGIN_CLI" HOST USER PORT --password-stdin < PASSWORD_FILE (omit flag and redirect for key login). '+
       (testing?'This request is a project test. Pass --test. ':'Add --test for project tests. ')+
       'Keep passwords out of arguments and logs. Pass the returned search object to this tool, then observe the named window first. No registration or /sshme.'});
    }
    // Private, loopback-only stdin handoff. It cannot send GUI input, read
    // saved credentials, change the test target or mint a runner.exec handle.
    let i=0;
    while(i<8&&(round.resources.has('T'+(i+1) as TemporaryKey)||round.aliases?.has('T'+(i+1) as TemporaryKey)))i++;
    if(i===8)return json(res,200,refused('temporary_target_limit'));
    let login;
    try{login=this.temporary.desktop(task,manager,args,i);}
    catch{return json(res,200,refused('invalid_temporary_target'));}
    if(login.target.nativeDesktop==='test')round.nativeDesktopTest=true;
    if(nativeDesktopTesting(round)){
     const issue=await manager.testingRestriction(task,'personal');
     if(issue||login.target.nativeDesktop!=='test'){
      login.target.endPersonalTurn();
      return decline(issue??'intent_not_authorized');
     }
    }
    if(!open()||round.desktopStopped||round.desktopRestricted||!this.desktopAllowed(ch,round)){
     login.target.endPersonalTurn();
     return decline('binding_changed');
    }
    try{await this.bindResource(ch,round,login.key,login.target);}
    catch{login.target.endPersonalTurn();return json(res,200,refused('binding_changed'));}
    return json(res,200,{status:'prepared',dispatch:'not_sent',target:login.key,canReplay:false});
   }
   if(round.needsChoice){
    const origin=tool==='search'?args?.target:ch.registry.selection(args?.handle)?.route.origin;
    if(needsChoice(round,round.resources.get(origin)))return json(res,200,{...refused('ambiguous_work'),status:'needs_decision',matches:[],
     next:'Ask which work to continue before resuming it.'});
   }
   if(tool==='search'&&args?.query==='runner.select'||tool!=='search'&&ch.registry.describe(args?.handle,round.id)?.name==='runner.select'){
    const entries=this.targetStores(ch,round);
    if(!entries)return json(res,200,{...refused('selection_unavailable'),matches:[]});
    let targets;
    try{targets=await readTargets(entries);}
    catch{return json(res,200,{...refused('selection_storage_failed'),matches:[]});}
    if(!open()||!round.connectionEpoch)
     return json(res,200,{...refused(this.state(scope,task).revoked?'permission_revoked':'binding_changed'),matches:[]});
    const active={turn:round.id,target:choiceVersion(targets),mode:'control' as const,callId,
     current:async()=>open()&&!!round.connectionEpoch&&await ch.binding.current()&&open()&&!!round.connectionEpoch};
    const invoke=invocation(engine,selectTestTarget.name,selectTestTarget.inputSchema.required);
    if(tool==='search'){
     // Discovery can include test filters. Only the subsequent select call
     // may set the platform and destination of a future preference.
     if(!object(args)||Object.keys(args).some(k=>!['query','intent','platform','limit'].includes(k))||
        args.intent!==undefined&&args.intent!=='test'||args.platform!==undefined&&args.platform!=='windows'&&args.platform!=='linux')
      return json(res,200,{...refused('invalid_query'),matches:[]});
     const result=ch.registry.search({query:args.query,limit:args.limit},active);
     for(const match of result.matches)Object.assign(match,{invoke});
     return json(res,200,result);
    }
    if(tool!==invoke?.tool)return json(res,200,{...refused('wrong_capability'),invoke});
    return json(res,200,await ch.registry.call(args,active));
   }
   let selection:Active['selectedBy'],purpose:TestPlatform|undefined;
   if(tool==='search'){
    if(!object(args)||Object.keys(args).some(k=>!['query','limit','origin','intent','resume','target','job','platform','equivalent'].includes(k))||
       typeof args.query!=='string'||!args.query.trim()||args.query.length>256||
       args.job!==undefined&&(typeof args.job!=='string'||!/^[a-zA-Z0-9_.-]{1,48}$/.test(args.job))||
       args.platform!==undefined&&args.platform!=='windows'&&args.platform!=='linux'||
       args.equivalent!==undefined&&(!isSavedKey(args.equivalent)||args.query!=='runner.exec'||args.intent!=='test'||
        !args.job||!args.platform||args.origin!==undefined||args.target!==undefined||args.resume!==undefined&&args.resume!=='auto')||
       args.resume!==undefined&&(typeof args.resume!=='string'||args.resume!=='auto'&&!/^[a-f0-9-]{36}$/.test(args.resume))||
       args.origin!==undefined&&args.origin!=='testing'&&args.origin!=='sshme'||
       args.target!==undefined&&(args.origin!==undefined||args.intent==='assist'&&(typeof args.target!=='string'||!round.resources.get(args.target as TemporaryKey)?.target?.nativeDesktop)||!isSavedKey(args.target)&&
         (args.resume!==undefined||typeof args.target!=='string'||!/^T[1-8]$/.test(args.target)))||
       args.intent!==undefined&&args.intent!=='test'&&args.intent!=='assist'&&args.intent!=='maintain'||
       args.limit!==undefined&&(!Number.isInteger(args.limit)||Number(args.limit)<1||Number(args.limit)>5))
     return json(res,200,{...refused('invalid_query'),matches:[]});
    if(args.query==='connections'&&!args.target&&!args.resume&&!args.origin&&!args.intent)
     return await this.savedTargets(ch,round,entries=>json(res,200,{matches:[],
      ...(!entries.length?{next:'No named logins. This list excludes the dedicated test login (origin=testing).'}:{}),
      connections:entries.map(({scope,row})=>{
      const {target,name,platform,host,port,username}=row;
      return name?{target,name,platform,scope}:{target,host,port,username,platform};
     })}));
    if(args.intent!=='maintain'&&!round.resources.get(args.target as TemporaryKey)?.target?.nativeDesktop)await round.prepareProject?.();
    if(!open())return json(res,200,{...refused('binding_changed'),matches:[]});
    // Only a stable saved version may narrow a continuation. T labels
    // resolve against this submission for new operations only.
    const named=args.target as TemporaryKey|SavedKey|undefined;
    const requested:Partial<WorkRoute>={intent:args.intent,origin:named&&!isSavedKey(named)?round.aliases?.get(named)??named:named??args.origin};
    job=args.job;
    // Preparing files for a new test follows that test. Resuming a file
    // operation instead uses the original file receipt and destination.
    const file=args.query==='runner.transfer'&&args.resume!==undefined,platform=args.platform,resume=args.resume;
    const implicit=!requested.origin&&(!resume||resume==='auto')&&!round.temporary&&!file&&
     round.personalRequest!=='test'&&!(round.ready&&remoteInput(round.requestId).singleUse);
    // A platform narrows automatic continuation to test history before
    // checking for ambiguity. Leave bare continuations open to other work.
    if(implicit&&round.work&&!requested.intent&&(!resume&&!round.personalRequest||resume==='auto'&&platform))
     requested.intent='test';
    const entries=implicit&&requested.intent==='test'?this.targetStores(ch,round):undefined;
    let targets=entries?await readTargets(entries).catch(()=>undefined):undefined;
    if(entries&&!targets)return json(res,200,{...refused('selection_unavailable'),matches:[]});
    const known=targets&&platform&&chosenTest(targets,platform,job);
    const history=resume==='auto'||!resume&&!requested.origin&&requested.intent==='test'&&!!(job||platform)&&!file;
    if(args.resume!==undefined||history){
     const select=async()=>{
      if(!context)return [];
      if(history&&(file||requested.intent==='test'||job)){
       return findHistory(context,{...requested,job,platform:file?undefined:platform,file,after:known?.after});
      }
      if(resume==='auto'&&!requested.intent&&!requested.origin)return continuationChoices(context,requested);
      return findWork(context,resume as string,requested);
     };
     const choices=await select().catch(()=>undefined);
     if(!open()||!await ch.binding.current()||!open())return json(res,200,{...refused('binding_changed'),matches:[]});
     if(!choices)return json(res,200,{...refused('receipt_unavailable'),matches:[]});
     if(choices.length>1){
      const personal=choices.some(ref=>ref.origin==='sshme')&&!round.personalStopped&&(
       !!sshme?.hasAssociation(task,round.requestId)||!!await round.resources.get('sshme')?.target?.valid()||
       !!round.personalRelation&&round.personalRelation===await sshme?.relationVersion(task).catch(()=>undefined));
      if(!open()||!await ch.binding.current()||!open())return json(res,200,{...refused('binding_changed'),matches:[]});
      round.needsChoice=true;
      return json(res,200,{...refused('ambiguous_work'),status:'needs_decision',matches:[],
       choices:choices.slice(0,8).map(ref=>workChoice(ref,personal)),truncated:choices.length>8,
       next:'Ask the user which work to continue. Do not act or choose by recency.'});
     }
     work=choices[0];
     job=work?.job||job;
     if(work?.pending)return json(res,200,{...refused('reconcile_required'),matches:[],workRef:work.workRef,operationId:work.pending,
      next:'Check the original receipt before continuing. Never repeat an uncertain operation.'});
    }
    // A bare continuation identifies the activity before its intent is
    // known. Exact receipts never enter implicit target selection.
    purpose=testPurpose(platform,work);
    if(implicit&&!requested.intent&&work?.fact&&work.intent==='test'&&purpose){
     const stores=this.targetStores(ch,round);
     targets=stores&&await readTargets(stores).catch(()=>undefined);
     if(stores&&!targets)return json(res,200,{...refused('selection_unavailable'),matches:[]});
     if(!open()||!await ch.binding.current()||!open())return json(res,200,{...refused('binding_changed'),matches:[]});
     requested.intent='test';
    }
    const selectedTest=known&&args.job===job?known:targets&&chosenTest(targets,purpose,job);
    if(!work&&resume&&!selectedTest?.locked&&!selectedTest?.after)return json(res,200,{...refused('work_not_found'),matches:[],
     next:'Ask which work to continue. Do not select another device or start a new operation.'});
    if(!purpose&&targets&&needsTestPlatform(targets,selectedTest,job))
     return json(res,200,{...refused('platform_required'),matches:[],
      next:'Specify the test platform (windows or linux) so the correct saved choice can be used.'});
    const native=selectedTest&&independentChoice(selectedTest);
    if(native){
     if(!open()||!await ch.binding.current()||!open())return json(res,200,{...refused('binding_changed'),matches:[]});
     return json(res,200,native);
    }
    const resolved=selectedTest&&this.resolveTestChoice(round,selectedTest,work);
    if(resolved){
     work=undefined;requested.origin=resolved.origin;selection=resolved.selection;
     borrowId=selectedTest?.locked?.borrowId;
    }
    const choice=selectRoute(round,requested,work);
    if('reason' in choice)return json(res,200,{...choice,matches:[]});
    route=choice;
    selectedBy=selection??(work?'receipt':named?'named':args.origin||args.intent==='assist'?'explicit':
     round.personalRequest?'request':round.project?'personal_project':'dedicated_default');
    const {origin}=route;
    if(isSavedKey(origin)&&!round.resources.has(origin)){
     await this.prepareSaved(ch,round,origin);
     if(!open()||!round.resources.has(origin))return json(res,200,{...refused('target_changed'),matches:[]});
    }
    if(origin!=='testing'&&origin!=='sshme'&&!isSavedKey(origin)&&!round.temporary?.includes(origin)&&!round.resources.get(origin)?.target?.nativeDesktop)
     return json(res,200,{...refused('temporary_target_expired'),matches:[]});
    // Preparation validates the actual input and relationship. A page
    // hint, saved login, or work reference cannot supply that proof.
    if(origin==='testing'){
     try{await round.prepareTesting?.();}
     catch{return json(res,200,{...refused('target_changed'),matches:[]});}
    }
    if(origin==='sshme')await this.preparePersonal(round);
    const selected=round.resources.get(origin);
    if(resolved?.expectedBinding&&(!selected?.target||choiceBinding(targetId(selected.target))!==resolved.expectedBinding))
     return json(res,200,{...refused('target_changed'),matches:[],next:'The selected login changed. Select a current login. Do not substitute.'});
    if(origin==='sshme'&&route.intent==='test'&&round.personalRequest!=='test'){
     const project=round.project;
     if(project&&(!selected?.target||selected.target.revision!==project.revision||selected.target.runner.workdir!==project.workdir))
      return json(res,200,{...refused('project_connection_unavailable'),matches:[],
       next:'The personal project is unavailable. Never use another copy.'});
     if(!manager||!project&&!round.personalRequest&&!round.personalRelation&&!sshme?.resumableTasks?.().includes(task))
      return json(res,200,{...refused('intent_not_authorized'),matches:[]});
    }
    if(!selected)return json(res,200,origin==='sshme'?await personalFailure():{...refused('target_unavailable'),matches:[]});
    if(work&&(!context||!sameWorkTarget(context,targetId(selected.target),work)))
     return json(res,200,{...refused('target_changed'),matches:[],next:'The original target has changed. Do not redirect this work.'});
    turn=selected;
    if(isSavedKey(args.equivalent)){
     const blocked=(reason:string)=>json(res,200,{...refused(reason),matches:[]});
     const original=selected.target,to=args.equivalent;
     if(selectedTest?.locked||round.personalRequest==='test')return blocked('target_locked');
     if(!original||!manager||!targets||!ch.binding.projectIdentity||!platform||!job||round.projectUnknown||
        origin!=='testing'&&!isSavedKey(origin)||origin===to)return blocked('equivalence_unverified');
     const issue=await manager.testingRestriction(task,origin==='testing'?'dedicated':'personal',original.revision);
     if(issue!=='runner_busy')return blocked(issue??'equivalence_unverified');
     if(!round.resources.has(to))await this.prepareSaved(ch,round,to);
     const candidate=round.resources.get(to);
     if(!candidate?.target||!open()||!await candidate.target.validLogin?.())return blocked('target_changed');
     if(original.platform!==platform||candidate.target.platform!==platform)return blocked('equivalence_unverified');
     const request={from:origin,to,originalRevision:original.revision,targetRevision:candidate.target.revision,
      job,platform,projectIdentity:ch.binding.projectIdentity} as const;
     const proof=await manager.equivalentTest(task,request);
     if(!proof)return blocked('equivalence_unverified');
     equivalent={...request,...proof,version:choiceVersion(targets)};
     work=undefined;selection=selectedBy='equivalent';turn=candidate;route={intent:'test',origin:to};
    }
   }else{
    if(tool!=='call'&&(typeof tool!=='string'||!Object.hasOwn(operationNames,tool)))return json(res,400,refused('invalid_request'));
    // A call can only use the binding captured by its own search. Never
    // look up another origin based on call arguments or the last search.
    const choice=ch.registry.selection(args?.handle);
    // A retired Work handle says nothing about whether the personal login
    // now needs confirmation. Only a lookup for the current turn can tell.
    if(choice?.round&&choice.round!==round.id)return json(res,200,refused('stale_handle'));
    const selected=choice&&round.resources.get(choice.route.origin);
    if(!choice||!selected||selected.id!==choice.id)
     return json(res,200,choice?.route.origin==='sshme'?await personalFailure(true):refused('stale_handle'));
    turn=selected;
    route=choice.route;job=choice.job;selectedBy=choice.selectedBy;borrowId=choice.borrowId;equivalent=choice.equivalent;
    if(equivalent&&context){
     const facts=await findHistory(context,{job,intent:'test',platform:equivalent.platform}).catch(()=>undefined);
     if(!facts)return json(res,200,refused('receipt_unavailable'));
     const unknown=facts.find(fact=>fact.pending);
     if(unknown)return json(res,200,{...refused('reconcile_required'),workRef:unknown.workRef,operationId:unknown.pending});
    }
   }
   const personal=turn.origin==='sshme';
   const namedSSH=turn.origin!=='testing'&&!personal;
   const scopedChoice=selectedBy==='conversation'||selectedBy==='project'||selectedBy==='account'||selectedBy==='borrow';
   const attached=()=>open()&&!needsChoice(round,turn)&&(!scopedChoice||!!round.connectionEpoch)&&
    round.resources.get(turn.origin)===turn&&!turn.cancel.signal.aborted;
   const loanCurrent=async()=>{
    if(!borrowId)return true;
    const local=this.targetStores(ch,round)?.[0];
    return !!local&&await local.store.testChoices(local.project)
     .then(view=>view.choices.some(c=>c.job===job&&c.borrowId===borrowId),()=>false);
   };
   const equivalentCurrent=async()=>{
    if(!equivalent)return true;
    const stores=this.targetStores(ch,round),prior=round.resources.get(equivalent.from)?.target;
    if(!manager||!stores||!prior||prior.revision!==equivalent.originalRevision||
       turn.target?.revision!==equivalent.targetRevision)return false;
    const settings=await readTargets(stores).catch(()=>undefined);
    if(!settings||choiceVersion(settings)!==equivalent.version)return false;
    if(equivalent.from==='testing'){
     if((await manager.boundTarget(task).catch(()=>undefined))?.revision!==prior.revision)return false;
    }else if(!await prior.validLogin?.())return false;
    return (await manager.equivalentTest(task,equivalent))?.proof===equivalent.proof;
   };
   const live=async()=>attached()&&await ch.binding.current()&&await loanCurrent()&&await equivalentCurrent()&&attached();
   const maintaining=route.intent==='maintain';
   const loan=personal&&route.intent==='test';
   const asProject=loan&&round.personalRequest!=='test'&&!!round.project;
   const nativeDesktop=turn.target?.nativeDesktop;
   const nativeTest=()=>!!nativeDesktop&&nativeDesktopTesting(round);
   if(nativeDesktop&&(maintaining||tool==='search'&&!desktopQuery(args.query)))
    return json(res,200,{...refused('desktop_only'),matches:[]});
   const namedDesktop=(isSavedKey(turn.origin)||nativeDesktop)&&!maintaining&&turn.target?.windows&&ch.provider?.savedWindows===true;
   const runnerOnly=namedSSH&&!namedDesktop||loan&&!asProject&&round.personalRequest!=='test';
   const current=async()=>await live()&&(!turn.target||await (maintaining?turn.target.validLogin?.()??false:turn.target.valid()))&&
    (!loan&&!nativeTest()||!!manager&&!await manager.testingRestriction(task,'personal'))&&attached();
   const issue=maintaining||nativeDesktop&&!nativeTest()?undefined:loan||namedSSH?await manager?.testingRestriction(task,'personal',isSavedKey(turn.origin)?turn.target?.revision:undefined):personal?undefined:(await manager?.testingRestriction(task,'dedicated',turn.target?.revision)??(turn.invalidTestingConfig?'testing_config_invalid':undefined));
   if(!await (issue?live():current()))return json(res,200,personal?await personalFailure():{...refused('binding_changed'),matches:[]});
   if(issue&&nativeDesktop)return json(res,200,tool==='search'?{...refused(issue),matches:[]}:refused(issue));
   if(nativeDesktop==='assist'&&nativeTest())
    return json(res,200,tool==='search'?{...refused('intent_not_authorized'),matches:[]}:refused('intent_not_authorized'));
   const wantsDesktop=tool==='search'?ch.registry.requestsDesktop(args.query):
    ch.registry.describe(args?.handle,turn.id)?.name.startsWith('desktop.');
   if(!issue&&!runnerOnly&&wantsDesktop){
    if(tool==='search')await turn.prepareDesktop?.();
    if(turn.checkLimit&&turn.desktop){
     const limit=ch.provider?.viewOnly?'view':await manager?.desktopLimit(key(scope,task),'control',false).catch(unavailableDesktopLimit);
     if(limit!==turn.desktopMode)void this.detachDesktop(ch,turn);
     else delete turn.checkLimit;
    }
   }
   const desktopMode=!issue&&turn.desktop&&await turn.desktop.current()?turn.desktopMode:'disabled' as const;
   if(!attached())return json(res,200,refused('binding_changed'));
   const change=equivalent?{from:equivalent.from,to:equivalent.to,reason:'runner_busy'}:undefined;
   const label=namedSSH?{origin:isSavedKey(turn.origin)?'saved':'temporary',intent:route.intent,target:turn.origin,change}:
     asProject?{...route,project:'personal',workdir:round.project!.workdir}:route;
   const owner=root?{root,scope,task,generation,engine,job,borrowed:selectedBy==='borrow'||personal&&round.personalRequest==='test',
    projectIdentity:ch.binding.projectIdentity,projectRevision:maintaining?undefined:context?.projectRevision,requestId:round.requestId,clientInstance,
    work:context?{...route,round:round.work?round.id:undefined,group:round.routeGroup}:undefined}:undefined;
   const desktopIdentity=ch.provider instanceof DesktopReleases?ch.provider.current():undefined;
   const active={owner,desktopMode,desktopIdentity,route,selectedBy,borrowId,equivalent,
    testPlatform:route.intent==='test'?purpose:undefined,
    workRef:work?.fresh?undefined:work?.workRef,turn:turn.id,target:targetId(turn.target),callId,mode:'control' as const,current};
   const policy=this.permissions(round);
   const allowed=(name:string)=>nativeDesktop&&!name.startsWith('desktop.')||runnerOnly&&!name.startsWith('runner.')?false:name==='runner.inspect'?policy?.inspect===true:
    !name.startsWith('desktop.')||policy?.desktop===true;
   if(tool==='search'){
    if(namedSSH&&runnerOnly&&desktopQuery(args.query)&&!maintaining){
     const reason=!turn.target?.windows?'unsupported_environment':!isSavedKey(turn.origin)?'reusable_login_required':
      !ch.provider?'provider_unavailable':'provider_unsupported_target';
     return json(res,200,{...refused(reason),...label,matches:[],layer:'provider',
      next:reason==='reusable_login_required'?'This login is single-use. A reusable Windows login on this target is required.':
       'GUI unavailable for this target. Keep SSH and files on the same machine. Never simulate input in a shell.'});
    }
    if(!ch.provider&&!runnerOnly&&desktopQuery(args.query))return json(res,200,{
     ...refused('provider_unavailable'),...label,layer:'provider',matches:[],next:'Desktop is unavailable. Do not use shell input or change machines.'});
    const result=ch.registry.search({query:args.query,limit:args.limit},active);
    const reader=this.releases?.current('runner.inspect');
    for(const match of result.matches){
     Object.assign(match,label,{invoke:invocation(engine,match.name,match.inputSchema.required),selectedBy});
     if(selection)Object.assign(match,{selection,locked:selection==='conversation'||selection==='borrow',job});
     if(change)Object.assign(match,{requiresInputs:true,next:'Explain the original machine, busy reason and verified replacement to the user. Supply the attested project inputs.'});
     if(maintaining&&match.name==='runner.exec'){
      match.description='Read status or logs only. POSIX: hostname, uptime, df -h, tail -n 50 /var/log/app.log, systemctl is-active SERVICE. Windows: hostname, Get-Service -Name SERVICE, Get-Content -LiteralPath C:\\Logs\\app.log -Tail 50. No inputs, tests or shell expressions.';
     }else if(match.name==='runner.exec'&&round.project&&!personal){
      Object.assign(match,{project:'personal',requiresInputs:true});
      match.description+=' The project is on the personal computer. List its relative source inputs to run a verified copy.';
     }
     if(work&&!work.fresh)Object.assign(match,{workRef:work.workRef});
     if(work?.fact)Object.assign(match,{selection:'history',job:work.job||undefined,platform:work.platform||undefined});
     if(reader&&match.name===reader.id)Object.assign(match,{implementation:reader.version});
     if(turn.lease&&match.name.startsWith('desktop.'))Object.assign(match,{implementation:ch.provider?.version});
    }
    return json(res,200,{...result,matches:result.matches.filter(match=>allowed(match.name))});
   }
   if(tool!=='call'||engine==='codex'&&!ch.binding.assistanceOnly){
    const capability=ch.registry.describe(args?.handle,turn.id,true);
    if(!capability||operationNames[tool as keyof typeof operationNames]!==capability.name){
     const invoke=capability&&invocation(engine,capability.name,capability.required);
     return json(res,200,{...refused('wrong_capability'),invoke,
      next:invoke?'Use '+invoke.name+' with this handle and arguments. Nothing was sent.':'Search for the current capability again.'});
    }
   }
   const cancel=new AbortController();
   res.once('close',()=>cancel.abort());
   const name=ch.registry.describe(args?.handle,turn.id)?.name;
   // Device identity comes from this handle's checked Host binding, even
   // when a provider omits metadata or supplies a conflicting label.
   const device=turn.target&&name?.startsWith('desktop.')?
    {purpose:turn.target.purpose,alias:turn.target.alias,revision:turn.target.revision.slice(0,12)}:undefined;
   const decline=(reason:string)=>json(res,200,{...refused(reason),...device,...label});
   if(name&&!allowed(name))return decline('provider_unavailable');
   if(issue&&name&&name!=='work.report')return json(res,200,{...refused(issue),...label,...device,layer:'policy',purpose:label.origin,next:testingGuidance[issue]});
   const visualSteps=name==='desktop.run'&&Array.isArray(args?.arguments?.steps)?
    args.arguments.steps.filter((step:any)=>step?.frame!==undefined||['click','doubleClick','drag'].includes(step?.op)||
     ch.binding.assistanceOnly&&['x','y','toX','toY'].some(k=>step?.[k]!==undefined)):[];
   if(visualSteps.length){
    if(!client?.images||client!==ch.client)return decline('model_image_unsupported');
    if(!turn.frame||visualSteps.some((step:any)=>step.frame!==turn.frame))return decline('inspect_first');
   }
   const observation=name==='desktop.inspect'?Symbol():undefined;
   if(observation){turn.observation=observation;delete turn.frame;}
   const signals=[turn.cancel.signal,cancel.signal];
   if(name?.startsWith('desktop.')&&turn.desktopCancel)signals.push(turn.desktopCancel.signal);
   if(visualSteps.length&&client)signals.push(client.retired.signal);
   const state=this.state(scope,task);
   state.inFlight++;state.revision++;
   // A cancelled HTTP waiter may detach from an execution still in progress.
   let holds=1;
   const release=()=>{if(!--holds){state.inFlight--;state.revision++;}};
   const track=(work:Promise<unknown>)=>{holds++;void work.then(release,release);};
   const valid=async()=>await current()&&(name!=='desktop.run'||!(ch.provider instanceof DesktopReleases)||
     desktopIdentity===ch.provider.current());
   const result=await ch.registry.call(args,{...active,track,current:valid},AbortSignal.any(signals)).finally(release);
   // Capture Runner outcomes and Host refusals which never reached the device.
   // The provider deduplicates by operation ID. Never recurse on report itself.
   if(turn.reports&&name&&name!=='work.report'&&typeof result.operationId==='string'&&
      !result.eventId&&!result.reportUnavailable&&!result.replay){
    const status=String(result.status??'error');
    try{
     const logged=await turn.reports.record({scope:desktopScope(ch.binding.scope),task:ch.binding.task},{name,operationId:result.operationId},{
      status:['verified','delivered','observed','ok'].includes(status)?'ok':status,
      reason:typeof result.reason==='string'?result.reason:undefined,
      phase:typeof result.stage==='string'?result.stage:name==='runner.exec'&&typeof result.phase==='string'?result.phase:undefined,
      result:{dispatch:result.dispatch}
     });
     if(logged)result.eventId=logged.eventId;
    }catch{result.reportUnavailable=true;}
   }
   if(!res.destroyed&&attached()&&turn.desktop&&ch.notice&&ch.notice.target===active.target&&
      (name==='desktop.inspect'||name==='desktop.run'||name==='runner.exec')&&await current()){
    result.reminder??=ch.notice.text;
    delete ch.notice;
   }
   if(res.destroyed)return;
   if(!await current())return json(res,200,{status:'effect_unknown',reason:'binding_changed',canReplay:false});
   const output=projectModelReport(result,client===ch.client&&client?.images===true);
   // Chat has no attested model vision capability. An explicit still can
   // be viewed through the CLI, but cannot carry a frame or grant input.
   if(ch.binding.assistanceOnly&&name==='desktop.inspect'&&args.arguments?.image===true&&output.status==='observed'){
    const image=projectModelReport(result,true).image as {data:string}|undefined;
    if(image&&image.data.length<=8*1024*1024)output.image=image;
   }
   if(observation&&turn.observation===observation&&turn.lease?.identity===desktopIdentity&&
      output.status==='observed'&&typeof output.frame==='string'&&output.image)
    turn.frame=output.frame;
   json(res,200,{...output,...device,...label,...(namedSSH?{purpose:label.origin}:{}),canReplay:false});
  }catch{if(!res.headersSent&&!res.destroyed)json(res,409,refused('request_failed'));}
 }
}
