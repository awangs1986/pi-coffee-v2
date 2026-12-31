import {reserveOperation,settleOperation,type OperationOwner,type WorkRoute} from './operations.js';
import {Check} from 'typebox/value';
import type {TSchema} from 'typebox';
import {createHash,randomBytes,randomUUID} from 'node:crypto';

export type Mode='observe'|'control'|'desktop-control';
export type Active={
 owner?:OperationOwner;
 workRef?:string;
 borrowId?:string;
 testPlatform?:import('../work-connections.js').TestPlatform;
 equivalent?:import('../testing-availability.js').EquivalentTest;
 track?:(work:Promise<unknown>)=>void;
 route?:WorkRoute;
 selectedBy?:'receipt'|'named'|'explicit'|'request'|'personal_project'|'dedicated_default'|'sshme'|'conversation'|'project'|'account'|'borrow'|'equivalent';
 desktopMode?:'view'|'background'|'control'|'disabled';
 desktopIdentity?:object;
 binding?:{target:{purpose:'testing'|'sshme';alias:string;generation:string};blocked:boolean};
 callId?:string;operationId?:string;turn:string;target:string;mode:Mode;current?:()=>Promise<boolean>};
export type Params=Record<string,unknown>;
export type Definition={
 name:string;version:number;description:string;aliases:string[];tags:string[];
 effect:'read'|'observe'|'write';scopes:('work'|'shared')[];
 providerId:string;entrypointId:string;priority:number;timeoutMs:number;
 inputSchema:Params;resultSchema?:Params;requires?:string[];
};
// Published manifests use risk/capabilities. Bundled adapters use the
// normalized effect/tags pair internally. Never merge both policy sources.
export type Manifest=Omit<Definition,'tags'|'effect'|'resultSchema'>&{
 risk:Definition['effect'];capabilities:string[];resultSchema:Params;
};
const fields=new Set(['name','version','description','aliases','scopes','providerId','entrypointId',
 'priority','timeoutMs','inputSchema','resultSchema','requires']);
function normalize(record:Definition|Manifest):Definition|undefined{
 if(!object(record))return;
 const extra=Object.keys(record).filter(k=>!fields.has(k));
 if('risk' in record){
  if(!record.resultSchema||extra.some(k=>k!=='risk'&&k!=='capabilities'))return;
  const {risk,capabilities,...base}=record;
  return {...base,effect:risk,tags:capabilities};
 }
 if(extra.some(k=>k!=='tags'&&k!=='effect'))return;
 return record;
}
export type Executor={
 invoke:(args:Params,signal:AbortSignal,operationId:string,active:Active)=>Promise<Params>;
 probe?:()=>Promise<boolean>;
 provider?:()=>string;
 close?:()=>Promise<void>|void;
};
export type Loader=(definition:Definition,signal:AbortSignal)=>Promise<Executor>;
type Ticket={name:string;revision:number;active:Active};
type Match=Pick<Definition,'name'|'description'|'effect'|'inputSchema'>&{handle:string;availability:'unverified';requires:string[]};
type Result={revision:number;matches:Match[];reason?:string;next?:string};
export const refused=(reason:string)=>({status:'refused',reason,canReplay:false,dispatch:'not_sent'});
export const object=(value:unknown):value is Params=>!!value&&typeof value==='object'&&!Array.isArray(value);
const id=/^[a-z][a-z0-9_.-]{0,79}$/;
// A deliberately small schema vocabulary for bundled declarations. Never
// evaluate code, resolve external refs, or accept a malformed nested field.
function schema(value:unknown,depth=0):boolean{
 if(!object(value)||depth>10||Object.keys(value).some(k=>![
   'description','type','enum','anyOf','items','properties','additionalProperties','required',
   'minimum','maximum','minLength','maxLength','minItems','maxItems'
 ].includes(k)))return false;
 if(value.description!==undefined&&typeof value.description!=='string')return false;
 if(value.anyOf!==undefined)return Array.isArray(value.anyOf)&&value.anyOf.length>0&&value.anyOf.every(v=>schema(v,depth+1));
 for(const k of ['minimum','maximum','minLength','maxLength','minItems','maxItems'])
  if(value[k]!==undefined&&!Number.isFinite(value[k]))return false;
 if(value.enum!==undefined&&(!Array.isArray(value.enum)||!value.enum.length||value.enum.some(x=>!['boolean','number','string'].includes(typeof x))))return false;
 if(value.type==='array')return schema(value.items,depth+1);
 if(value.type!=='object')return ['boolean','number','integer','string'].some(t=>t===value.type);
 const props=value.properties,required=value.required??[];
 return object(props)&&Array.isArray(required)&&required.every(k=>typeof k==='string'&&Object.hasOwn(props,k))&&
   Object.values(props).every(v=>schema(v,depth+1))&&typeof value.additionalProperties==='boolean';
}
interface Running {ready:Promise<Executor>;uses:number;stop:AbortController;timer?:NodeJS.Timeout}
function waitFor<T>(promise:Promise<T>,signal:AbortSignal){
 if(signal.aborted)return Promise.reject(signal.reason);
 return new Promise<T>((resolve,reject)=>{
  const abort=()=>reject(signal.reason);
  signal.addEventListener('abort',abort,{once:true});
  promise.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
 });
}
const remoteWrites=new Set(['runner.exec','runner.transfer','desktop.run']);
export class ToolRegistry {
 private workers=new Map<Definition,Running>();
 private retire(d:Definition){
  const row=this.workers.get(d);
  if(!row)return;
  this.workers.delete(d);clearTimeout(row.timer);row.stop.abort();
  return row.ready.then(w=>w.close?.()).catch(()=>undefined);
 }
 private definitions=new Map<string,Definition[]>();
 private revisions=new Map<string,number>();
 private handles=new Map<string,Ticket>();
 private receipts=new Map<string,{digest:string;summary:Params;at:number}>();
 private revision=0;
 private closed=false;
 constructor(private scope:'work'|'shared',private loaders:Record<string,Loader>,private idleMs=60000,private now=Date.now){}
 private health=new WeakMap<Definition,{failures:number;until:number}>();
 register(record:Definition|Manifest){
  const source=normalize(record);
  if(this.closed||!source||![source.name,source.providerId,source.entrypointId].every(k=>typeof k==='string'&&id.test(k))||
     !id.test(source.entrypointId)||!Object.hasOwn(this.loaders,source.entrypointId)||
     typeof this.loaders[source.entrypointId]!=='function'||!Number.isInteger(source.version)||source.version<1||
     !Number.isFinite(source.priority)||!Number.isInteger(source.timeoutMs)||source.timeoutMs<1||source.timeoutMs>350000||
     typeof source.description!=='string'||!source.description.trim()||
     ![source.aliases,source.tags,source.scopes,source.requires??[]].every(a=>Array.isArray(a)&&a.every(t=>typeof t==='string'&&t.trim().length>0&&t.length<=128))||
     !source.scopes.length||!source.scopes.every(s=>s==='work'||s==='shared')||!['read','observe','write'].includes(source.effect)||
     source.inputSchema?.type!=='object'||source.inputSchema.additionalProperties!==false||!schema(source.inputSchema)||
     source.resultSchema!==undefined&&!schema(source.resultSchema))return false;
  const rows=this.definitions.get(source.name)??[];
  if(rows.some(d=>d.providerId===source.providerId||d.version!==source.version||d.effect!==source.effect||
    JSON.stringify(d.inputSchema)!==JSON.stringify(source.inputSchema)))return false;
  this.definitions.set(source.name,[...rows,structuredClone(source)].sort((a,b)=>b.priority-a.priority||a.providerId.localeCompare(b.providerId)));
  this.revisions.set(source.name,++this.revision);
  return true;
 }
 unregister(name:string,provider:string){
  const rows=this.definitions.get(name);
  if(!rows?.some(x=>x.providerId===provider))return false;
  for(const d of rows)if(d.providerId===provider)void this.retire(d);
  const next=rows.filter(x=>x.providerId!==provider);
  if(next.length)this.definitions.set(name,next);else this.definitions.delete(name);
  this.revisions.set(name,++this.revision);
  return true;
 }
 private eligible(name:string,active:Active){
  if(name==='runner.select'&&active.route)return [];
  if(active.route?.origin==='sshme'&&name==='work.report')return [];
  if(name.startsWith('desktop.')&&(active.desktopMode==='disabled'||name==='desktop.run'&&active.desktopMode==='view'))return [];
  return (this.definitions.get(name)??[]).filter(d=>d.scopes.includes(this.scope)&&(
    active.mode==='control'||d.effect!=='write'||active.mode==='desktop-control'&&
    d.name==='desktop.run'&&d.entrypointId==='desktop.run'&&d.providerId==='desktop-runner'));
 }
 private score(text:string){
  const normalize=(s:string)=>s.normalize('NFKC').trim().toLowerCase();
  const query=normalize(text);
  return (d:Definition)=>{
   if(d.name===query)return 10000;
   if(id.test(query)&&query.includes('.'))return 0;
   const words=d.aliases.map(normalize);
   if(words.includes(query))return 5000;
   const includes=(word:string)=>word.length>0&&query.includes(word);
   const matched=words.filter(includes).reduce((n,w)=>Math.max(n,w.length),0);
   return (matched?500+matched:0)+[...new Set([...d.tags,...d.name.split('.')].map(normalize))].filter(includes).length;
  };
 }
 requestsDesktop(text:string){
  const score=this.score(text);
  for(const [name,rows] of this.definitions)if(name.startsWith('desktop.')&&rows.some(score))return true;
  return false;
 }
 private rank(text:string,active:Active){
  const rank=this.score(text);
  return [...this.definitions.keys()].flatMap(name=>{
   const d=this.eligible(name,active)[0];
   if(!d)return [];
   const score=rank(d);
   return score?[{d,score}]:[];
  }).sort((a,b)=>b.score-a.score||a.d.name.localeCompare(b.d.name));
 }
 search(input:unknown,active:Active):Result{
  const result:Result={revision:this.revision,matches:[]};
  if(this.closed||!object(input)||Object.keys(input).some(k=>k!=='query'&&k!=='limit')||
     typeof input.query!=='string'||!input.query.trim()||input.query.length>256||
     input.limit!==undefined&&(!Number.isInteger(input.limit)||Number(input.limit)<1||Number(input.limit)>5))
   return {...result,reason:'invalid_query'};
  const limit=Number(input.limit??3);
  const ranked=this.rank(input.query,active);
  for(const {d} of ranked){
   // Pi has a generic call tool. Distinguish local reads on transport loss
   // without keeping a second handle map. Authorization still uses the full key.
   const localRead=d.effect==='read'&&(d.name==='runner.inspect'||d.name==='desktop.status');
   const handle=(localRead?'read.':'')+randomBytes(24).toString('base64url');
   const match:Match={name:d.name,description:d.description,inputSchema:structuredClone(d.inputSchema),effect:d.effect,availability:'unverified',requires:[...d.requires??[]],handle};
   if(Buffer.byteLength(JSON.stringify({...result,matches:[...result.matches,match]}))>8192){
    if(!result.matches.length)return {...result,reason:'narrow_query',next:'Search for an individual action in '+d.name.split('.')[0]};
    break;
   }
   this.handles.set(handle,{name:d.name,revision:this.revisions.get(d.name)!,active:{...active}});
   if(this.handles.size>256)this.handles.delete(this.handles.keys().next().value!);
   result.matches.push(match);
   if(result.matches.length===limit)break;
  }
  return result.matches.length?result:{...result,reason:'no_match',next:'Describe one action and the object it acts on.'};
 }
 // An approval label is descriptive only. Do not consume a handle, load a
 // provider or grant access here. call() still validates the target and schema.
 selection(handle:unknown){
  const ticket=typeof handle==='string'?this.handles.get(handle):undefined;
  if(!this.closed&&ticket?.active.route)return {id:ticket.active.turn,round:ticket.active.owner?.work?.round,
   route:ticket.active.route,job:ticket.active.owner?.job,selectedBy:ticket.active.selectedBy,borrowId:ticket.active.borrowId,
   equivalent:ticket.active.equivalent};
 }
 describe(handle:string,turn:string,includeSchema=false){
  const ticket=this.handles.get(handle);
  if(this.closed||!ticket||ticket.active.turn!==turn||ticket.revision!==this.revisions.get(ticket.name))return;
  const definition=this.eligible(ticket.name,ticket.active)[0];
  if(definition)return {name:definition.name,effect:definition.effect,...(includeSchema?{required:definition.inputSchema.required}:{})};
 }
 async call(input:unknown,active:Active,signal=AbortSignal.timeout(350000)):Promise<Params>{
  if(this.closed||!object(input)||typeof input.handle!=='string'||!object(input.arguments))return refused('invalid_request');
  const ticket=this.handles.get(input.handle);
  if(!ticket||ticket.revision!==this.revisions.get(ticket.name))return refused('stale_handle');
  const previous=ticket.active;
  if(previous.turn!==active.turn||previous.mode!==active.mode)return refused('stale_handle');
  if(previous.target!==active.target)return refused(ticket.name==='runner.select'?'selection_changed':'stale_handle');
  const d=this.eligible(ticket.name,active)[0];
  if(!d||Object.keys(input).some(k=>k!=='arguments'&&k!=='handle')||
     !Check(d.inputSchema as TSchema,input.arguments))return refused('invalid_arguments');
  // A Windows SSH endpoint can run both PowerShell and WSL. The handle
  // carries the test purpose that selected it, independently of its OS.
  if(d.name==='runner.exec'&&previous.testPlatform&&
     previous.testPlatform!==(input.arguments.environment==='windows'?'windows':'linux'))
   return refused('unsupported_environment');
  const valid=async()=>!signal.aborted&&!this.closed&&(!active.current||await active.current())&&
    !this.closed&&ticket.revision===this.revisions.get(ticket.name);
  if(!await valid())return refused('binding_changed');
  let receipt;
  const operationId=randomUUID();
  const owner=remoteWrites.has(d.name)?active.owner:undefined;
  if(owner){
   try{
    const prior=await reserveOperation(owner,{...active,workRef:previous.workRef},d.name,input.arguments,operationId);
    if(prior)return prior;
   }catch{return refused('receipt_unavailable');}
  }else if(active.callId&&d.effect==='write'){
   const key=JSON.stringify([active.turn,active.callId]);
   const digest=createHash('sha256').update(JSON.stringify([d.name,d.version,active.target,input.arguments])).digest('hex');
   const prior=this.receipts.get(key);
   if(prior)return prior.digest===digest?{...prior.summary,replay:true,canReplay:false}:refused('operation_conflict');
   if(this.receipts.size>=4096){
    for(const [id,row] of this.receipts)if(this.now()-row.at>=86400000)this.receipts.delete(id);
    if(this.receipts.size>=4096)return refused('receipt_limit');
   }
   receipt={digest,at:this.now(),summary:{operationId,status:'effect_unknown',dispatch:'unknown'} as Params};
   this.receipts.set(key,receipt);
  }
  // A receipt lookup above is valid across provider generations. A new
  // mutation, even with an identical view string after rollback, is not.
  const first:Params=d.name==='desktop.run'&&previous.desktopIdentity!==active.desktopIdentity?
   refused('inspect_first'):await this.attempt(d,input.arguments,signal,valid,{...active,operationId});
  if(owner)await settleOperation(owner,operationId,first).catch(()=>{});
  if(receipt)receipt.summary={operationId:first.operationId??operationId,status:first.status,dispatch:first.dispatch,
   ...(d.name==='runner.exec'?{phase:first.phase,businessStarted:first.businessStarted,directory:first.directory,
     directoryPolicy:first.directoryPolicy,testStarted:first.testStarted,reason:first.reason}:{}),
   ...(d.name==='desktop.run'?{id:first.id,progress:first.progress,verifiedThrough:first.verifiedThrough}:{} )};
  const result={provider:d.providerId,operationId,...first,
   ...(owner?.work&&first.dispatch!=='not_sent'&&!first.replay?{workRef:previous.workRef??operationId}:{})};
  if(d.effect==='write'||first.dispatch!=='not_sent'||!['provider_unavailable','unsupported'].includes(String(first.reason)))return result;
  const next=this.eligible(ticket.name,active)[1];
  if(!next||!await valid())return result;
  const replacement=await this.attempt(next,input.arguments,signal,valid,active);
  return {...replacement,provider:next.providerId,switchedFrom:d.providerId,switchReason:first.reason};
 }
 private async attempt(d:Definition,args:Params,signal:AbortSignal,valid:()=>Promise<boolean>,active:Active):Promise<Params>{
  const state=this.health.get(d)??{failures:0,until:0};
  this.health.set(d,state);
  if(state.until>this.now())return refused('provider_unavailable');
  if(state.until){
   state.until=Infinity;
   const check=await this.execute(d,{},signal,valid,active,true);
   if(check.status==='healthy'){state.until=0;state.failures=0;return refused('recovered_inspect_again');}
   state.until=this.now()+60000;return refused('provider_unavailable');
  }
  const result=await this.execute(d,args,signal,valid,active);
  if(result.reason==='provider_unavailable'){
   if(++state.failures>=3)state.until=this.now()+60000;
  }else if(!state.until)state.failures=0;
  return result;
 }
 private async execute(d:Definition,args:Params,signal:AbortSignal,valid:()=>Promise<boolean>,active:Active,probe=false):Promise<Params>{
  let row=this.workers.get(d);
  if(!row){
   const stop=new AbortController();
   row={uses:0,ready:Promise.resolve().then(()=>this.loaders[d.entrypointId](structuredClone(d),stop.signal)),stop};
   this.workers.set(d,row);
  }
  clearTimeout(row.timer);row.uses++;
  const deadline=AbortSignal.timeout(d.timeoutMs);
  const bounded=AbortSignal.any([row.stop.signal,signal,deadline]);
  let sent=false,invalidHandshake=false;
  try{
   const worker=await waitFor(row.ready,bounded);
   if(typeof worker?.invoke!=='function'){invalidHandshake=true;throw Error('bad_handshake');}
   if(!await valid()||bounded.aborted)return refused('binding_changed');
   if(probe)return {status:worker.probe&&await waitFor(worker.probe(),bounded)?'healthy':'failed'};
   sent=true;
   const operationId=active.operationId??randomUUID();
   const execution=worker.invoke(args,bounded,operationId,active);
   active.track?.(execution);
   const owner=active.owner;
   // Cancelling a waiter does not cancel an operation already at the device.
   // A delayed, validated receipt may only complete its original intent.
   if(owner&&remoteWrites.has(d.name))void execution.then(result=>{
    if(bounded.aborted&&object(result)&&(!d.resultSchema||Check(d.resultSchema as TSchema,result)))
     return settleOperation(owner,operationId,result);
   }).catch(()=>{});
   const reply=await waitFor(execution,bounded);
   if(!object(reply)||d.resultSchema&&!Check(d.resultSchema as TSchema,reply))
    return {status:'error',reason:'invalid_result',dispatch:'unknown',effect:'unknown',canReplay:false};
   return {...reply,provider:worker.provider?.()??d.providerId};
  }catch{
   // The loader can serve both origins. A cancelled caller must not abort
   // an independent command that happens to use this same capability.
   if(!signal.aborted&&this.workers.get(d)===row)void this.retire(d);
   if(sent)return {status:'error',stage:'dispatch',reason:'effect_unknown',dispatch:'unknown',effect:'unknown',canReplay:false};
   const stage=signal.aborted?'cancelled':deadline.aborted?'startup_timeout':invalidHandshake?'handshake':'load';
   return {...refused(signal.aborted?'cancelled':'provider_unavailable'),stage};
  }finally{
   if(!--row.uses&&this.workers.get(d)===row)
    row.timer=setTimeout(()=>void this.retire(d),this.idleMs).unref();
  }
 }
 async close(){this.closed=true;this.receipts.clear();this.handles.clear();this.definitions.clear();await Promise.all([...this.workers.keys()].map(d=>this.retire(d)));}
}
