import {basename,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {DesktopOptions,ReportStore} from '@pi-coffee/desktop-provider';
import {R16,verifyDesktopInstall,verifyR16Install} from './desktop-artifacts.js';
import {isTestingBinding,resolveAuthorizedWindowsTurn,retireTurn,type ManagedProvider,type WithdrawalListener} from './desktop-authority.js';
import type {DesktopBinding,DesktopCapability} from './desktop-provider.js';
import type {InitializeTurn} from './desktop-r10.js';
import {DesktopJournal} from './desktop-journal.js';
import type {Binding,ChannelRequest,ComputerUse,Connection,Extensions,Release,Session} from './desktop-r16-contract.js';
import {registeredR16Display} from './desktop-r16-display.js';
import {adaptR16Session} from './desktop-r16-session.js';
import {bindR16Transfer} from './desktop-r16-transfer.js';
import type {LocalSendTarget,TransferServer} from './transfer.js';
import {r16Transport} from './desktop-r16-transport.js';

type Candidate={
 root:string;assets:string;transfer?:TransferServer;tasks:readonly string[];mode:'view'|'business';
 initializeTurn?:InitializeTurn;onReminder?:DesktopOptions['onReminder'];
 channel?:(request:ChannelRequest)=>Promise<Connection>;
};
type Lease={session:Session;close():Promise<void>};
const listed=(tasks:readonly string[],scope:string,task:string)=>
 !!scope&&!!task&&!scope.includes('/')&&!task.includes('/')&&tasks.includes(scope+'/'+task);
const object=(properties:Record<string,unknown>,required:string[]=[])=>({type:'object',properties,required,additionalProperties:false});
const natural={type:'integer',minimum:0},positive={type:'integer',minimum:1};
const text={type:'string',minLength:1};
function catalog({release,tools}:ReturnType<ComputerUse['describe']>):DesktopCapability[]{
 if(release.assistant!==R16.version||release.profile!==R16.profile||release.driver!==R16.driver||
    release.protocol!==R16.protocol||release.buildId!==R16.buildId||tools.length!==3)throw Error('desktop_release_mismatch');
 function schema(name:string,effect:string,properties:Record<string,unknown>,required:string[]=[]){
  const entry=tools.find(tool=>tool.name===name);
  if(!entry||entry.effect!==effect||JSON.stringify(entry.required)!==JSON.stringify(required)||
    JSON.stringify(entry.fields)!==JSON.stringify(Object.keys(properties)))throw Error('desktop_manifest_mismatch');
  return object(properties,required);
 }
 return [
  {name:'desktop.status',effect:'read',description:'Local status and handshake if connected. Does not connect.',
   inputSchema:schema('status','local',{})},
  {name:'desktop.inspect',effect:'observe',
   description:'Read a named window first. Resolve ambiguity by inspecting returned IDs. For edits inspect the observed windowId again with requestControl. Never replay uncertain input.',
   inputSchema:schema('inspect','observe',{window:{...text,maxLength:512},query:{type:'string'},offset:natural,image:{type:'boolean'},
    region:object({x:natural,y:natural,width:positive,height:positive},['x','y','width','height']),requestControl:{type:'boolean'}},['window'])},
  {name:'desktop.run',effect:'write',
   description:'Use the latest control view as base. Prefer observed background controls. Use only offered commands and check their results.',
   inputSchema:schema('run','write',{base:text,steps:{type:'array',minItems:1,items:{type:'object',
    required:['op'],properties:{op:text},additionalProperties:true}}},['base','steps'])}
 ];
}

// Reports from a personal lease must never appear in Work. The public R16
// session owns its event IDs. Command and transfer events stay in V2's store.
function scopedReports(live:Map<DesktopBinding,Lease>,store?:ReportStore):ReportStore{
 const find=({scope,task}:{scope:string;task:string})=>{
  const matching=[...live].filter(([b])=>b.scope===scope&&b.task===task&&b.target.purpose==='testing'&&!b.signal.aborted);
  if(matching.length===1)return matching[0][1].session;
 };
 return {
  record:async(...args)=>store?.record(...args),
  async list(owner,filter){
   const session=find(owner);
   const rows=await session?.events(filter);
   if(rows?.length)return rows.map(e=>({...e,system:{...e.system},notes:e.notes.map(note=>({...note}))}));
   return await store?.list(owner,filter)??[];
  },
  async report(owner,input){
   const session=find(owner);
   if(session&&(await session.events(input.eventId?{eventId:input.eventId}:{operationId:input.operationId})).length)
    return session.report(input);
   if(!store)throw Error('report_not_found');
   return store.report(owner,input);
  }
 };
}

export async function createR16Provider(config:Candidate){
 const {root,assets,mode,tasks,channel,onReminder,initializeTurn}=config;
 if(!['view','business'].includes(mode)||!tasks.length)throw Error('desktop_not_authorized');
 const base=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
 const project=basename(base)==='dist'?dirname(base):base;
 await verifyR16Install(project,assets);
 if(fileURLToPath(import.meta.resolve(R16.name))!==resolve(project,'node_modules',R16.name,R16.entry))
  throw Error('desktop_install_mismatch');
 const {createComputerUse}=await import('@computer-use/provider');
 const probe=createComputerUse({signal:new AbortController().signal,current:()=>false,async channel(){throw Error('unavailable');}});
 const capabilities=catalog(probe.describe());
 if(!(await probe.retire()).ready)throw Error('desktop_manifest_mismatch');
 const legacy=await verifyDesktopInstall().then(()=>import('@pi-coffee/desktop-provider')).catch(()=>undefined);
 const journal=await DesktopJournal.open(root),listeners=new Set<WithdrawalListener>();
 const live=new Map<DesktopBinding,Lease>(),opening=new Set<Promise<unknown>>();
 const reports=scopedReports(live,legacy?.createReports(root));
 const accepts=(scope:string,task:string)=>!draining&&listed(tasks,scope,task);
 const lifetime=new AbortController();
 let draining=false,closing:Promise<{ready:boolean;reason?:string}>|undefined;
 const stopped=(b:DesktopBinding,receipt:Release,reason?:string)=>{
  retireTurn(b);
  const state=journal.stopped(b,{confirmed:receipt.confirmed,...(receipt.eventId?{eventId:receipt.eventId}:{}),
   displayReturned:receipt.displayReturned},reason);
  if(!state)return;
  const {confirmed,outcome,display,revision,displayReturned,operation}=state;
  for(const listener of listeners)listener(b,{confirmed,outcome,display,revision,displayReturned,operationId:operation?.operationId});
 };
 async function open(b:DesktopBinding){
  const {scope,task,generation,target:{purpose,revision}}=b;
  const grant=await resolveAuthorizedWindowsTurn(b);
  if(!grant||!accepts(scope,task)||!['view','background','control'].includes(grant.mode))throw Error('desktop_not_authorized');
  const level=mode==='view'?'view':grant.mode;
  const binding:Binding={scope,task,generation,target:{domain:purpose,revision},mode:level};
  const signal=AbortSignal.any([lifetime.signal,b.signal]);
  const current=async (ctx:Binding)=>!signal.aborted&&ctx.scope===scope&&ctx.task===task&&ctx.generation===generation&&
   ctx.target.domain===purpose&&ctx.target.revision===revision&&ctx.mode===level&&
   b.scope===scope&&b.task===task&&b.generation===generation&&b.target.purpose===purpose&&b.target.revision===revision&&
   await resolveAuthorizedWindowsTurn(b)===grant&&!signal.aborted;
  const transport=r16Transport(b,grant,assets);
  const extensions:Extensions={images:b.images===true};
  if(grant.nativeDesktop&&purpose==='saved'&&level==='control')extensions.allowLaunch=true;
  if(isTestingBinding(b)){
   if(level!=='view'){
    const init=await initializeTurn?.(b,grant);
    const save=init?.saveTarget??grant.saveTarget;
    if(save)extensions.saveTarget=async(ctx,id)=>await current(ctx)?save(b,id??''):undefined;
    extensions.allowProcesses=true;
    extensions.allowLaunch=level==='control';
    if(level==='control')extensions.documentExecutable=init?.documentExecutable;
    if(onReminder)extensions.onReminder=async(ctx,summary)=>{
     if(summary.reminder&&await current(ctx))await onReminder(b,summary.reminder);
    };
   }
   extensions.onEvent=(_ctx,event)=>{
    console.info('[pi-coffee] desktop_r16_event',{eventId:event.eventId,status:event.system.status});
   };
   const file=process.env.PI_COFFEE_DESKTOP_DISPLAY_FILE;
   if(!channel&&file){
    if(!legacy)throw Error('desktop_display_unavailable');
    const display=await registeredR16Display(file,process.env.PI_COFFEE_DESKTOP_RDP_RUNTIME,b,grant,transport,legacy);
    if(display?.start){
     const start=display.start;
     display.start=request=>{journal.display(b,'unconfirmed');return start(request);};
    }
    extensions.display=display;
   }
  }
  if(!await current(binding))throw Error('binding_changed');
  const target:LocalSendTarget={scope,task,target:b.target.alias,revision,windows:true,
   current:()=>current(binding),
   execute:({command,input,signal})=>transport.file({kind:'exec',command,localSendInput:input},binding,signal)
  };
  // One lifetime per binding. The package checks the remote cache before asking for a byte channel.
  const deadline=performance.now()+340000;
  const managed=channel?undefined:bindR16Transfer({
   binding,signal,target,current,server:config.transfer?.directAvailable?config.transfer:undefined,
   remainingMs:()=>deadline-performance.now(),reserveMs:60000,
   scp:async({source,destination,signal})=>{
    const result=await transport.file({kind:'upload',local:source,remote:destination.replaceAll('\\','/')},binding,signal);
    if(result.code!==0)throw Error('desktop_scp_failed');
   },
   onStart:entry=>console.info('[pi-coffee] desktop_r16_transfer_start',entry),
   onReceipt:entry=>console.info('[pi-coffee] desktop_r16_transfer_receipt',entry),
   onAttempt:entry=>console.info('[pi-coffee] desktop_r16_transfer_attempt',entry)
  });
  const provider=channel?createComputerUse({root,signal,current,extensions,channel}):
   createComputerUse({root,extensions,...transport,...managed!});
  let raw:Session;
  try{
   raw=await provider.open(binding);
   if(!await current(binding))throw Error('binding_changed');
   journal.opened(b,true);
  }catch(error){await provider.retire();throw error;}
  const adapted=adaptR16Session(raw,b,level,async()=>{
   let receipt:Release={confirmed:false},reason:string|undefined='stop_unknown';
   try{
    receipt=await raw.close();
    const retirement=await provider.retire();
    reason=retirement.ready?undefined:retirement.reason??'stop_unknown';
   }finally{
    signal.removeEventListener('abort',abort);
    live.delete(b);
    stopped(b,receipt,reason);
   }
  },extensions.allowLaunch===true);
  const abort=()=>{void adapted.close().catch(()=>{});};
  live.set(b,{session:raw,close:adapted.close});
  signal.addEventListener('abort',abort,{once:true});
  if(signal.aborted){await adapted.close();throw Error('binding_changed');}
  return adapted;
 }
 function retire(){
  return closing??=(async()=>{
   draining=true;
   lifetime.abort();
   await Promise.allSettled(opening);
   await Promise.all([...live.values()].map(x=>x.close()));
   return journal.retirement();
  })();
 }
 const result:ManagedProvider & {retire:typeof retire}={
  id:'desktop-runner',version:R16.version,delivery:{release:'R16',windowsPackageVersion:R16.version},
  capabilities,savedWindows:true,viewOnly:mode==='view',journal,reports,accepts,retire,deliversReminders:!!onReminder,
  async open(b){
   if(draining)throw Error('provider_retired');
   const request=open(b);
   opening.add(request);
   try{return await request;}finally{opening.delete(request);}
  },
  work(b){
   if(b.target.purpose!=='testing'||b.signal.aborted||mode==='view'||!accepts(b.scope,b.task))return;
   // The controller can designate a document before first inspection.
   // No command registration or retention may open a new device channel.
   const active=()=>{
    const lease=live.get(b);
    if(!lease||b.signal.aborted)throw Error('binding_changed');
    return lease.session;
   };
   return {
    register(record){
     const session=active();
     if(record.source==='desktop')throw Error('invalid_launch');
     if(record.source==='scheduled'||record.source==='child')return session.registerProcess(record);
     return session.registerProcess({...record,source:record.source});
    },
    retain:(ref,reason)=>active().retainProcess(ref,reason),
    async check({stage}){
     const summary=await active().checkResources(stage);
     if('result' in summary)throw Error('resources_unavailable');
     return summary;
    }
   };
  },
  subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);},
  closeFailed:b=>stopped(b,{confirmed:false},'stop_unknown'),
  async lastStop(b){return journal.latest(b);},
  async shutdown(){
   try{
    const result=await retire();
    if(!result.ready)console.warn('[pi-coffee] desktop_r16_retirement_blocked',result.reason);
   }finally{journal.close();}
  }
 };
 return result;
}
