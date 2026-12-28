import {automatedConversationRequest} from '../../shared/conversation-relay.js';
import {PluginPolicy} from '../../shared/plugin-policy.js';
import type {ReportInput,TrustedFileSpec} from '@pi-coffee/desktop-provider';
import {operationNames,projectModelReport} from './client.js';
import {DesktopReleases,type DesktopLease} from './desktop-releases.js';
import {DesktopTurn,desktopEntries,desktopLimit} from './desktop.js';
import {randomBytes,randomUUID} from 'node:crypto';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {json,readJson} from '../../shared/http.js';
import type {RunnerManager} from '../runners.js';
import {authorize,type ManagedProvider as DesktopProvider} from '../desktop-authority.js';
import type {DesktopBinding} from '../desktop-provider.js';
import type {ImageInput} from '../../shared/protocol.js';
import {settleOperation,reconcileDesktop,readOperation,readTaskSafety,revokeTask,confirmRevocation,
 findWork,sameWorkTarget,type WorkReference} from './operations.js';
import type {ToolReleases} from './releases.js';
import {ToolRegistry,refused,object,type Loader} from './registry.js';
import {runnerCapabilities,type Capability} from './runner.js';
import {transferCapability} from './transfer.js';

type Target=NonNullable<Awaited<ReturnType<RunnerManager['boundTarget']>>> & {
 confirmDelivery?:()=>Promise<void>;
 blocked?:boolean;readiness?:{windowsReady:boolean;wslReady:boolean};
};
interface Context {
 scope:string;task:string;engine:'pi'|'codex';generation:string;workspace:string;
 assistanceOnly?:boolean;manager?:RunnerManager;sshme?:RunnerManager;current:()=>Promise<boolean>;
}
export type Binding=Context & {target:(id:string)=>Promise<Target|undefined>};
type ClientState={ready:boolean;images:boolean;modelKey?:string};
type Origin='testing'|'sshme';
type Resource={
 id:string;origin:Origin;intent:'test'|'assist';target?:Target;invalidTestingConfig?:boolean;
 reports?:DesktopProvider['reports'];cancel:AbortController;
 installDesktop?:()=>DesktopTurn|undefined;switching?:boolean;observation?:symbol;
 desktop?:DesktopTurn;lease?:DesktopLease;desktopMode?:ReturnType<typeof desktopLimit>;frame?:string;documentOwner?:string;
};
type Turn={
 id:string;requestId:string;primary:Origin;mixed:boolean;resources:Map<Origin,Resource>;
 initializing:boolean;personalStopped?:boolean;needsChoice?:boolean;preparePersonal?:()=>Promise<void>;preparing?:Promise<void>;settling?:Promise<void>;
};
function resource(turn:Turn|undefined,id:string){
 if(turn)for(const item of turn.resources.values())if(item.id===id)return item;
}
const personalRequired=()=>({...refused('sshme_reconfirmation_required'),matches:[],
 next:'Confirm /sshme for this personal operation. Do not substitute another device.'});
function workChoice(ref:WorkReference,personal:boolean){
 const label=ref.origin==='testing'?'Project test':ref.intent==='test'?'Temporary personal test':
  ref.name==='runner.transfer'?'Personal file':ref.name==='desktop.run'?'Personal desktop':'Personal command';
 if(ref.origin==='sshme'&&!personal)return {label,confirmationRequired:true};
 return {label,origin:ref.origin,intent:ref.intent,workRef:ref.workRef};
}
const testingGuidance={
 runner_busy:'The designated test machine is reserved. Wait or ask for an authorized alternative.',
 runner_offline:'The designated test machine is unreachable. Check its connection in test settings.',
 testing_paused:'Testing is paused. Wait for the testing restriction to be lifted.',
 testing_policy_unknown:'The testing policy could not be verified. Ask the operator to check it.',
 testing_config_invalid:'Check the test machine settings. The configuration is unreadable.'
};
type Channel={client?:ClientState&{retired:AbortController};document?:{owner:string;spec:TrustedFileSpec};notice?:{target:string;text:string};runtimeId:string;provider?:DesktopProvider;token:string;binding:Binding;registry:ToolRegistry;turn?:Turn;version:number};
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
const targetId=(t?:Target)=>JSON.stringify([t?.purpose,t?.revision,t?.blocked]);

/** The process has a directory endpoint, never a durable grant to a device. */
export class CoffeeTools {
 private readonly pendingDesktop=new Map<string,Set<()=>void>>();
 private stopping=new Map<string,Promise<void>>();
 maintenanceBlocked(){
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
 async toolActivity(scope:string,task:string,...roots:(string|undefined)[]){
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
  return {revision:row.revision,revoked:row.revoked,unknown:unknown||row.unknown,
   inFlight:row.inFlight,unresolved:row.unresolved,revoking:!!row.revoking||this.stopping.has(key(scope,task))};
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
 constructor(private provider?:DesktopProvider,private releases?:ToolReleases,private policy=new PluginPolicy()){}
 open(url:string,ctx:Context){
  const id=key(ctx.scope,ctx.task);
  this.state(ctx.scope,ctx.task).root=ctx.manager?.root??ctx.sshme?.root;
  this.withdraw(ctx.scope,ctx.task);
  const loaders:Record<string,Loader>=Object.create(null);
  const registry=new ToolRegistry('work',loaders);
  const binding:Binding={...ctx,target:async id=>resource(channel.turn,id)?.target};
  const owner={scope:desktopScope(ctx.scope),task:ctx.task};
  const provider=this.provider?.accepts?.(owner.scope,owner.task)===false?undefined:this.provider;
  const channel:Channel={runtimeId:randomUUID(),provider,binding,registry,token:randomBytes(32).toString('base64url'),version:0};
  const inspect:Capability={
   definition:{name:'runner.inspect',version:1,description:'Check the current target and dedicated test policy without connecting. Unverified discovery is not a pause. Never run tests on the Host.',
    aliases:['测试机','测试环境','remote machine','test environment'],tags:['runner','environment'],effect:'read',
    scopes:['work'],providerId:'host',entrypointId:'runner.inspect',priority:1,timeoutMs:5000,
    inputSchema:{type:'object',properties:{},additionalProperties:false}},
   load:async()=>({invoke:async(_args,_signal,_op,active)=>{
    const round=channel.turn,turn=resource(round,active.turn);
    if(!round||!turn)return refused('binding_changed');
    const t=turn.target;
    if(!t)return {...refused('target_unavailable'),next:'Configure a test machine. Never run tests on the Host.'};
    if(!this.permissions(round).inspect||this.releases?.unavailable('runner.inspect'))return refused('provider_unavailable');
    const reader=this.releases?.reader();
    try{
     const summary=await reader?.inspect({purpose:t.purpose,platform:t.platform});
     return {status:'observed',state:'configured',purpose:t.purpose,alias:t.alias,platform:t.platform,revision:t.revision.slice(0,12),
      // Only the dedicated runner reaches this point through both policy and binding checks.
      ...(turn.origin==='testing'?{testingPolicy:'allowed',connectivity:'unchecked'}:{}),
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
  for(const {definition,load} of [inspect,...runnerCapabilities(binding),transferCapability(binding),
   ...(provider?.reports&&!ctx.assistanceOnly?[report]:[]),
   ...desktopEntries(provider,id=>({invoke:(...args)=>this.invokeDesktop(channel,id,...args)}))]){
   loaders[definition.entrypointId]=load;
   if(!registry.register(definition))throw Error('Invalid capability '+definition.name);
  }
  this.channels.set(id,channel);
  this.sessions.set(channel.token,channel);
  return {url,token:channel.token,assistanceOnly:ctx.assistanceOnly,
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
  const turn=round.resources.get('testing');
  if(!turn?.desktop){this.end(scope,task);return;}
  return round.settling??=(async()=>{
   try{
    const result=await this.finish(scope,task);
    if(ch.turn===round&&result&&'reminder' in result&&result.reminder&&
       (!(turn.lease?.provider??ch.provider)?.deliversReminders||'notificationFailed' in result&&result.notificationFailed))
     ch.notice={target:targetId(turn.target),text:result.reminder};
   }finally{if(ch.turn===round)this.end(scope,task);}
  })();
 }
 end(scope:string,task:string){
  const ch=this.channels.get(key(scope,task));
  if(!ch)return;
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
  if(item.desktop)void this.stopDesktop(ch.binding.scope,ch.binding.task,item.desktop,item.lease);
  else item.lease?.release();
 }
 private readonly closingDesktops=new WeakMap<DesktopTurn,Promise<void>>();
 private async invokeDesktop(ch:Channel,id:string,...args:Parameters<DesktopTurn['invoke']>){
  const round=ch.turn,turn=resource(round,id),{scope,task}=ch.binding;
  const [name,input,signal]=args;
  if(!round||!turn?.desktop||round.settling||signal.aborted)return refused('desktop_permission_required');
  if(!this.permissions(round).desktop||ch.provider?.accepts?.(desktopScope(scope),task)===false)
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
       round.settling||round.needsChoice||round.resources.get(turn.origin)!==turn)return refused('binding_changed');
    if(!this.permissions(round).desktop)return refused('provider_unavailable');
    const next=turn.installDesktop?.();
    if(!next)return refused('provider_unavailable');
    turn.desktop=next;
   }finally{turn.switching=false;}
  }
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
  this.end(scope,task);this.sessions.delete(ch.token);this.channels.delete(id);
  void ch.registry.close();
 }
 async revalidate(scope:string,assistanceTask?:string){
  for(const ch of this.channels.values()){
   const round=ch.turn;
   if(ch.binding.scope!==scope||!round||assistanceTask!==undefined&&ch.binding.task!==assistanceTask)continue;
   for(const t of round.resources.values()){
    if(!t.target||assistanceTask!==undefined&&t.origin!=='sshme')continue;
    if(!await t.target.valid()){
     if(ch.turn!==round)continue;
     if(round.mixed)this.retire(ch,round,t);
     else this.end(scope,ch.binding.task);
    }else if(t.desktop&&!await t.desktop.current()&&ch.turn===round&&round.resources.get(t.origin)===t){
     const old=t.desktop,lease=t.lease;t.desktop=undefined;t.lease=undefined;delete t.frame;
     await this.stopDesktop(scope,ch.binding.task,old,lease);
    }
   }
  }
 }
 async close(){
  for(const {binding:b} of this.channels.values())this.withdraw(b.scope,b.task);
  try{await Promise.all(this.stopping.values());await this.provider?.shutdown?.();}
  finally{await this.releases?.close();}
 }
 async begin(scope:string,task:string,text:string,requestId:string,images?:ImageInput[],steer=false,queuedTarget?:string){
  if(this.handoffs.has(key(scope,task)))throw Error('Task handoff in progress');
  const ch=this.channels.get(key(scope,task));
  const continuation=requestId.startsWith('web-sshme-continue-');
  const personal=requestId.startsWith('web-sshme-')&&!continuation;
  if(!ch){if(personal||continuation)throw Error('SSH assistance is unavailable');return;}
  const priorRound=ch.turn,prior=priorRound?.resources.get('sshme');
  let optional=false;
  if(steer&&priorRound?.requestId.startsWith('web-sshme-work-test-'))throw Error('loan_in_progress');
  if(continuation){
   if(!ch.binding.sshme||ch.binding.assistanceOnly)throw Error('SSH assistance is unavailable');
   optional=await ch.binding.sshme.claimAssociation(task,text,requestId,images,!steer&&queuedTarget!==undefined);
   if(this.channels.get(key(scope,task))!==ch||ch.turn!==priorRound)throw Error('turn_changed');
  }
  // Steering joins the existing native turn. Do not retire its handles before
  // validating the input, and never convert an ordinary steer into assistance.
  if(steer){
   if(!priorRound&&ch.binding.assistanceOnly&&!personal)return;
   if(!priorRound||priorRound.initializing||priorRound.settling||!await ch.binding.current()||ch.turn!==priorRound)
    throw Error('target_changed');
   const testing=priorRound.resources.get('testing');
   if(!personal&&testing){
    const revision=await ch.binding.manager?.boundTarget(task).then(target=>target?.revision??'none',()=> 'invalid-testing-config')??'none';
    const pinned=testing.invalidTestingConfig?'invalid-testing-config':testing.target?.revision??'none';
    if(revision!==pinned||queuedTarget!==undefined&&queuedTarget!==pinned||ch.turn!==priorRound||
       priorRound.resources.get('testing')!==testing||priorRound.settling)throw Error('target_changed');
   }else if(queuedTarget!==undefined)throw Error('target_changed');
   if(!personal&&continuation&&/^(停止|停下|别动了|暂停|stop|pause)[。！! ]*$/i.test(text.trim())){
    // A stop may race a deferred grant being claimed by tool search.
    priorRound.personalStopped=true;
    delete priorRound.preparePersonal;
    ch.binding.sshme?.discardAssociation(task,priorRound.requestId);
    ch.binding.sshme?.discardAssociation(task,requestId);
    const active=priorRound.resources.get('sshme');
    if(active)this.retire(ch,priorRound,active);
    return false;
   }
   if(!personal&&!prior){
    // A steer cannot add personal access to an existing native request.
    // An associated Work already owns an exact, optionally unused proof.
    if(continuation){
     if(!priorRound.mixed||!priorRound.preparePersonal)throw Error('sshme_confirmation_required');
     ch.binding.sshme!.mergeAssociation(task,priorRound.requestId,requestId,desktopLimit(text));
    }else if(priorRound.preparePersonal||priorRound.preparing)throw Error('sshme_confirmation_required');
    if(testing&&ch.binding.manager){
     const mode=await ch.binding.manager.desktopLimit(key(scope,task),desktopLimit(text),false);
     if(ch.turn!==priorRound||priorRound.settling||testing.cancel.signal.aborted)throw Error('target_changed');
     if(testing.desktop&&mode!==testing.desktopMode){
      const old=testing.desktop,lease=testing.lease;
      testing.desktop=undefined;testing.lease=undefined;delete testing.frame;
      void this.stopDesktop(scope,task,old,lease);
     }
    }
    return false;
   }
   const target=prior?.target;
   const valid=()=>ch.turn===priorRound&&this.channels.get(key(scope,task))===ch&&
    !priorRound?.settling&&!prior?.cancel.signal.aborted;
   if(!personal&&!continuation)throw Error('sshme_confirmation_required');
   if(!prior||target?.purpose!=='sshme'||!valid()||!await ch.binding.current()||!await target.valid())throw Error('target_changed');
   const checked=await ch.binding.sshme?.assistance(task,text,requestId,images,true);
   if(!checked?.restrictAssistance||targetId(checked)!==targetId(target)||!valid()||
      !await checked.valid()||!await target.valid()||!valid())throw Error('target_changed');
   const mode=checked.restrictAssistance(desktopLimit(text));
   if(/^(停止|停下|别动了|暂停|stop|pause)[。！! ]*$/i.test(text.trim()))this.retire(ch,priorRound,prior);
   else if(prior.desktop&&mode!==prior.desktopMode){
    // A stricter instruction must retire the broader desktop immediately.
    // A later turn will acquire its own provider in the narrower mode.
    const old=prior.desktop,lease=prior.lease;
    prior.desktop=undefined;prior.lease=undefined;delete prior.frame;
    void this.stopDesktop(scope,task,old,lease);
   }
   return personal;
  }
  this.end(scope,task);
  const version=ch.version,b=ch.binding;
  await this.stopping.get(key(scope,task));
  const safety=await this.toolActivity(scope,task);
  if(safety.revoked||safety.unknown){
   if(personal||continuation)throw Error('Tool access revoked or unknown');
   return;
  }
  if(ch.version!==version||this.channels.get(key(scope,task))!==ch)throw Error('turn_changed');
  if(b.assistanceOnly&&!personal&&!continuation)return;
  if(!requestId||!await b.current()){if(personal||continuation)throw Error('SSH assistance request expired');return;}
  if(ch.version!==version||this.channels.get(key(scope,task))!==ch)throw Error('turn_changed');
  if(requestId.startsWith('web-sshme-work-test-')&&(b.assistanceOnly||!b.manager))throw Error('SSH assistance is unavailable');
  const mixed=!b.assistanceOnly&&(continuation||requestId.startsWith('web-sshme-work-'));
  const round:Turn={id:randomUUID(),requestId,primary:personal||b.assistanceOnly?'sshme':'testing',mixed,
   resources:new Map(),initializing:true};
  ch.turn=round;
  this.turnPolicy.set(round,this.policy.snapshot());
  const prepare=async()=>{
   if(ch.turn!==round||round.settling||!await b.current()||ch.turn!==round)throw Error('turn_changed');
   const selected=await b.sshme?.assistance(task,text,requestId,images);
   if(!selected||selected.purpose!=='sshme')throw Error('SSH assistance request expired');
   try{await this.bindResource(ch,round,'sshme',selected,text,steer);}
   catch(error){selected.endPersonalTurn?.();throw error;}
  };
  try{
   if(personal)await prepare();
   else if(optional)round.preparePersonal=prepare;
   if(!b.assistanceOnly&&(!personal||mixed)){
    let invalid=false;
    const selected=await b.manager?.boundTarget(task).catch(()=>{invalid=true;return undefined;});
    if(selected&&selected.purpose!=='testing')throw Error('target_changed');
    if(queuedTarget!==undefined&&queuedTarget!==(invalid?'invalid-testing-config':selected?.revision??'none'))throw Error('target_changed');
    if(ch.notice?.target!==targetId(selected))delete ch.notice;
    // An explicit personal request cannot grant desktop control over the
    // test runner, change its restrictions or supply a trusted document.
    await this.bindResource(ch,round,'testing',selected,personal?'':text,steer,invalid);
   }
   if(ch.turn!==round||personal&&!round.resources.has('sshme'))throw Error('turn_changed');
   round.initializing=false;
   return personal;
  }catch(error){
   if(ch.turn===round)this.end(scope,task);
   throw error;
  }
 }
 private async bindResource(ch:Channel,round:Turn,origin:Origin,selected:Target|undefined,text:string,steer:boolean,invalidTestingConfig=false){
   const b=ch.binding,{scope,task}=b,{requestId}=round;
   const personal=origin==='sshme',assistance=selected?.assistanceGrant;
   const active=()=>ch.turn===round&&!round.settling&&!(personal&&round.personalStopped)&&!round.resources.has(origin);
   if(!active())throw Error('turn_changed');
   const id=key(scope,task);
   // A restriction belongs to the Work, even before a device is selected or approved.
   // No grant can widen it and no personal assistance message can change it.
   const release=!steer&&!automatedConversationRequest(requestId)&&/^(解除(?:只读|后台|桌面操作)限制|恢复前台控制|allow foreground control)[。！! ]*$/i.test(text.trim());
   const requested=desktopLimit(text);
   const mode=personal?(selected?.restrictAssistance?.(requested)??requested):
    b.manager?await b.manager.desktopLimit(id,requested,release):'view';
   if(!active())throw Error('turn_changed');
   // Personal assistance never consults the Work inventory, persistent
   // permissions, display credentials or document/launch history.
   const policy=this.permissions(round);
   const grant=policy.desktop&&ch.provider&&selected?.windows?(personal?assistance:await b.manager?.desktopPermission()):undefined;
   const runnerRoot=personal?assistance?.runnerRoot:b.manager?.root;
   if(personal&&(!await selected?.valid()||!await b.current()))throw Error('SSH assistance request expired');
   if(!active())throw Error('turn_changed');
   const documentOwner=!personal&&grant&&grant.revision===selected?.revision?JSON.stringify([grant.id,grant.revision]):undefined;
   if(!personal&&ch.document?.owner!==documentOwner)delete ch.document;
   const turn:Resource={id:randomUUID(),origin,intent:personal&&!requestId.startsWith('web-sshme-work-test-')?'assist':'test',
    cancel:new AbortController(),target:selected,invalidTestingConfig,
    get reports(){return personal?undefined:ch.provider?.reports;}};
   round.resources.set(origin,turn);
   if(grant&&selected&&selected.revision===grant.revision&&ch.provider&&runnerRoot){
    if(/^(停止|停下|别动了|暂停|stop|pause)[。！! ]*$/i.test(text.trim()))return;
    turn.desktopMode=mode;
    turn.documentOwner=documentOwner;
    if(documentOwner&&selected.windows&&!automatedConversationRequest(requestId)){
     const path=documentPath(text);
     if(path&&ch.document?.spec.path!==path)ch.document={owner:documentOwner,spec:{path}};
     else if(!path&&/(?:[a-z]:[\\/]|\\\\)/i.test(text))delete ch.document;
    }
    const attached=()=>ch.turn===round&&!round.needsChoice&&round.resources.get(origin)===turn&&!turn.cancel.signal.aborted;
    const valid=async()=>attached()&&await b.current()&&
     await selected.valid()&&(grant.current===selected.valid||await grant.current())&&
     (!personal||turn.intent!=='test'||!!b.manager&&!await b.manager.testingRestriction(task,'personal'))&&attached()&&
     this.permissions(round).desktop&&ch.provider?.accepts?.(desktopScope(scope),task)!==false;
    const lease=(leaseId:string)=>{
     let stopped=false;
     const current=async()=>!stopped&&await valid()&&!stopped;
     const binding:DesktopBinding={scope:desktopScope(scope),task,generation:b.generation,engine:b.engine,
      runtimeId:ch.runtimeId,turn:leaseId,
      target:{purpose:selected.purpose,alias:selected.alias,revision:selected.revision},
      signal:turn.cancel.signal,current};
     authorize(binding,{purpose:selected.purpose,runnerRoot,grantId:grant.id,mode,current,stopped:()=>{stopped=true;},
      withConnection:async open=>{
       if(!await current())throw Error('binding_changed');
       // Do not hold the runner's serialization queue across network I/O.
       // Recheck the turn after reading credentials and pass only routing fields.
       const connection=await selected.withConnection(({host,username,port,platform},knownHosts,password)=>
        ({target:{host,username,port,platform},knownHosts,password}));
       if(!await current())throw Error('binding_changed');
       return open(connection.target,connection.knownHosts,connection.password);
      },
      saveTarget:personal?undefined:async()=>await current()&&ch.document?.owner===documentOwner?ch.document?.spec:undefined});
     return binding;
    };
    const provider=ch.provider;
    turn.installDesktop=()=>{
     // Keep the request/operation fence but isolate a late withdrawal
     // from the next provider's journal record.
     const leaseId=turn.desktop?randomUUID():turn.id;
     if(provider instanceof DesktopReleases){
      turn.lease=provider.acquire(desktopScope(scope),task);
      if(!turn.lease)return;
     }
     const root=b.manager?.root??b.sshme?.root,generation=b.generation,identity=targetId(selected);
     const desktopRequest=round.mixed?JSON.stringify([requestId,origin]):requestId;
     const desktop=new DesktopTurn(turn.lease?.provider??provider,lease(leaseId),mode,desktopRequest,async()=>{
      if(!await valid()||round.settling||!personal&&ch.document?.owner!==documentOwner)return;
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
     if(!personal&&selected.windows&&selected.runner&&!selected.blocked){
      const runner=selected.runner;
      desktop.setCommandProbe(async command=>{
       if(!await valid())return;
       const signal=AbortSignal.any([turn.cancel.signal,AbortSignal.timeout(8000)]);
       const result=await runner.run({kind:'exec',environment:'windows',command,signal});
       if(result.code!==0||signal.aborted||!await valid())return;
       return JSON.parse(result.stdout);
      });
     }
     return desktop;
    };
    turn.desktop=turn.installDesktop();
   }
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
  if(!ch||!turn)return;
  const root=ch.binding.manager?.root??ch.binding.sshme?.root;
  if(!root||!await ch.binding.current())return;
  const receipt=await readOperation(root,scope,task,turn.requestId,operationId);
  if(this.channels.get(key(scope,task))===ch&&ch.turn===turn)return receipt;
 }
 async handle(req:IncomingMessage,res:ServerResponse){
  try{
   const auth=req.headers.authorization;
   const ch=auth?.startsWith('Bearer ')?this.sessions.get(auth.slice(7)):undefined;
   const round=ch?.turn;
   if(ch&&this.state(ch.binding.scope,ch.binding.task).revoked)
    return json(res,200,{...refused('permission_revoked'),matches:[]});
   if(req.method!=='POST'||req.url!=='/coffee-tools'||!ch||!round||round.initializing||round.settling)return json(res,403,refused('expired_session'));
   const {tool,args,callId,supportsImages,modelKey,clientInstance}=await readJson(req,65536,5000);
   // Codex metadata comes only from the app-server callback. The Pi
   // extension reads its active model outside model-supplied arguments.
   if(ch.binding.engine==='pi'&&!ch.binding.assistanceOnly){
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
   const open=()=>ch.turn===round&&!round.settling;
   if(!open()||!await ch.binding.current()||!open())return json(res,200,{...refused('binding_changed'),matches:[]});
   const root=manager?.root??sshme?.root;
   const context=root&&!ch.binding.assistanceOnly?{root,scope,task,generation,engine}:undefined;
   let turn:Resource,work:WorkReference|undefined;
   // Only a later user turn can clarify ambiguous work. A model-supplied
   // selector or an earlier handle cannot replace that clarification.
   if(round.needsChoice)return json(res,200,{...refused('ambiguous_work'),status:'needs_decision',matches:[],
     next:'Ask which work to continue and wait for the next user turn.'});
   if(tool==='search'){
    if(!object(args)||Object.keys(args).some(k=>!['query','limit','origin','intent','resume'].includes(k))||
       typeof args.query!=='string'||!args.query.trim()||args.query.length>256||
       args.resume!==undefined&&(typeof args.resume!=='string'||args.resume!=='auto'&&!/^[a-f0-9-]{36}$/.test(args.resume))||
       args.origin!==undefined&&args.origin!=='testing'&&args.origin!=='sshme'||
       args.intent!==undefined&&args.intent!=='test'&&args.intent!=='assist'||
       args.limit!==undefined&&(!Number.isInteger(args.limit)||Number(args.limit)<1||Number(args.limit)>5))
     return json(res,200,{...refused('invalid_query'),matches:[]});
    if(args.resume!==undefined){
     const choices=context?await findWork(context,args.resume,{origin:args.origin,intent:args.intent}).catch(()=>undefined):[];
     if(!open()||!await ch.binding.current()||!open())return json(res,200,{...refused('binding_changed'),matches:[]});
     if(!choices)return json(res,200,{...refused('receipt_unavailable'),matches:[]});
     if(!choices.length)return json(res,200,{...refused('work_not_found'),matches:[],
      next:'Ask which work to continue. Do not select another device or start a new operation.'});
     if(choices.length>1){
      const personal=!!sshme?.hasAssociation(task,round.requestId)||!!await round.resources.get('sshme')?.target?.valid();
      if(!open()||!await ch.binding.current()||!open())return json(res,200,{...refused('binding_changed'),matches:[]});
      round.needsChoice=true;
      return json(res,200,{...refused('ambiguous_work'),status:'needs_decision',matches:[],
       choices:choices.slice(0,8).map(ref=>workChoice(ref,personal)),truncated:choices.length>8,
       next:'Ask the user which work to continue. Do not act or choose by recency.'});
     }
     work=choices[0];
    }
    const borrowed=round.mixed&&round.requestId.startsWith('web-sshme-work-test-');
    const origin=work?.origin??args.origin??(args.intent==='test'?(borrowed?'sshme':'testing'):args.intent==='assist'?'sshme':round.primary);
    if(origin!=='testing'&&origin!=='sshme')return json(res,200,{...refused('invalid_query'),matches:[]});
    if(work?.origin==='sshme'&&work.intent!==(borrowed?'test':'assist'))
     return json(res,200,{...refused('intent_not_authorized'),matches:[],
      next:'The original personal purpose requires a matching user confirmation. Never substitute another target.'});
    if(args.intent!==undefined&&args.intent!==(origin==='sshme'&&!borrowed?'assist':'test'))
     return json(res,200,{...refused('intent_not_authorized'),matches:[]});
    // Only the page-associated input can prepare a continuous grant. Two
    // concurrent searches share the same one-use proof, never a retry.
    if(origin==='sshme'){
     const prepare=round.preparePersonal;
     if(prepare){
      delete round.preparePersonal;
      round.preparing=prepare().catch(()=>{});
     }
     await round.preparing;
    }
    const selected=round.resources.get(origin);
    if(!selected)return json(res,200,origin==='sshme'?personalRequired():{...refused('target_unavailable'),matches:[]});
    if(work&&(!context||!sameWorkTarget(context,targetId(selected.target),work)||work.intent!==selected.intent))
     return json(res,200,{...refused('target_changed'),matches:[],next:'The original target has changed. Do not redirect this work.'});
    turn=selected;
   }else{
    if(tool==='call'&&engine==='codex'&&!ch.binding.assistanceOnly)return json(res,200,refused('wrong_capability'));
    if(tool!=='call'&&(typeof tool!=='string'||!Object.hasOwn(operationNames,tool)))return json(res,400,refused('invalid_request'));
    // A call can only use the binding captured by its own search. Never
    // look up another origin based on call arguments or the last search.
    const choice=ch.registry.selection(args?.handle);
    const selected=choice&&round.resources.get(choice.origin);
    if(!choice||!selected||selected.id!==choice.id)
     return json(res,200,choice?.origin==='sshme'?personalRequired():refused('stale_handle'));
    turn=selected;
   }
   const personal=turn.origin==='sshme';
   const attached=()=>open()&&!round.needsChoice&&round.resources.get(turn.origin)===turn&&!turn.cancel.signal.aborted;
   const live=async()=>attached()&&await ch.binding.current()&&attached();
   const loan=personal&&turn.intent==='test';
   const current=async()=>await live()&&(!turn.target||await turn.target.valid())&&
    (!loan||!!manager&&!await manager.testingRestriction(task,'personal'))&&attached();
   const issue=loan?await manager?.testingRestriction(task,'personal'):personal?undefined:(await manager?.testingRestriction(task,'dedicated',turn.target?.revision)??(turn.invalidTestingConfig?'testing_config_invalid':undefined));
   if(!await (issue?live():current()))return json(res,200,personal?personalRequired():{...refused('binding_changed'),matches:[]});
   const desktopMode=!issue&&turn.desktop&&await turn.desktop.current()?turn.desktopMode:'disabled' as const;
   if(!attached())return json(res,200,refused('binding_changed'));
   const route={origin:turn.origin,intent:turn.intent};
   const owner=root?{root,scope,task,generation,engine,requestId:round.requestId,clientInstance,
    work:context?route:undefined,selection:round.mixed?{round:round.id,...route}:undefined}:undefined;
   const desktopIdentity=ch.provider instanceof DesktopReleases?ch.provider.current():undefined;
   const active={owner,desktopMode,desktopIdentity,assistance:personal,workRef:work?.workRef,turn:turn.id,target:targetId(turn.target),callId,mode:'control' as const,current};
   const policy=this.permissions(round);
   const allowed=(name:string)=>name==='runner.inspect'?policy?.inspect===true:
    !name.startsWith('desktop.')||policy?.desktop===true;
   if(tool==='search'){
    if(work?.pending)return json(res,200,{...refused('reconcile_required'),matches:[],workRef:work.workRef,
     next:'Check the original receipt before continuing. Never repeat an uncertain operation.'});
    const result=ch.registry.search({query:args.query,limit:args.limit},active);
    const reader=this.releases?.current('runner.inspect');
    for(const match of result.matches){
     Object.assign(match,route);
     if(work)Object.assign(match,{workRef:work.workRef});
     if(reader&&match.name===reader.id)Object.assign(match,{implementation:reader.version});
     if(turn.lease&&match.name.startsWith('desktop.'))Object.assign(match,{implementation:ch.provider?.version});
    }
    return json(res,200,{...result,matches:result.matches.filter(match=>allowed(match.name))});
   }
   if(tool!=='call'){
    if(typeof tool!=='string'||!Object.hasOwn(operationNames,tool))return json(res,400,refused('invalid_request'));
    const capability=ch.registry.describe(args?.handle,turn.id);
    if(!capability||operationNames[tool as keyof typeof operationNames]!==capability.name)
     return json(res,200,refused('wrong_capability'));
   }
   const cancel=new AbortController();
   res.once('close',()=>cancel.abort());
   const name=ch.registry.describe(args?.handle,turn.id)?.name;
   // Device identity comes from this handle's checked Host binding, even
   // when a provider omits metadata or supplies a conflicting label.
   const device=turn.target&&name?.startsWith('desktop.')?
    {purpose:turn.target.purpose,alias:turn.target.alias,revision:turn.target.revision.slice(0,12)}:undefined;
   const decline=(reason:string)=>json(res,200,{...refused(reason),...device,...route});
   if(name&&!allowed(name))return decline('provider_unavailable');
   if(issue&&name&&name!=='work.report')return json(res,200,{...refused(issue),...route,...device,purpose:turn.origin,next:testingGuidance[issue]});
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
      phase:typeof result.stage==='string'?result.stage:undefined,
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
   json(res,200,{...output,...device,...route,canReplay:false});
  }catch{if(!res.headersSent&&!res.destroyed)json(res,409,refused('request_failed'));}
 }
}
