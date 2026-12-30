import {createHash,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {mkdir} from 'node:fs/promises';
import {runRunner,type RunnerOperation} from '../runner-ssh.js';
import {isProjectTransfer} from './project-inputs.js';
import {validSshHost,type SavedConnection,type WorkConnections} from '../work-connections.js';
import type {Runner,RunnerManager} from '../runners.js';

import {MAX_PROMPT_CHARS,type ImageInput} from '../../shared/protocol.js';

const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const proof=(text:string,images:ImageInput[]=[])=>digest([text,images.map(({type,data,mimeType})=>[type,data,mimeType])]);
export type TemporaryKey=`T${number}`;
export type NativeDesktopIntent='assist'|'test';
export type ConnectionCheck={current:()=>Promise<boolean>;signal:AbortSignal};
type Destination={runner:Runner;keyOnly?:boolean;password?:string;key:TemporaryKey};
function parse(value:unknown,i:number):Destination{
 const {host,username,port,platform,password,keyOnly}=value as Record<string,unknown>;
 if(keyOnly!==undefined&&(keyOnly!==true||password!==undefined)||!validSshHost(host)||
    typeof username!=='string'||!/^[a-zA-Z0-9_][\w.-]{0,63}$/.test(username)||
    typeof port!=='number'||!Number.isInteger(port)||port<1||port>65535||
    (platform!=='windows'&&platform!=='linux'&&platform!=='macos')||
    password!==undefined&&(typeof password!=='string'||!password||password.length>4096||/[\0\r\n]/.test(password)))throw Error('invalid_temporary_target');
 const key:TemporaryKey=`T${i+1}`;
 return {key,password,keyOnly,runner:{id:randomUUID(),name:key,host,port,platform,username,workdir:''}};
}
type Snapshot=Awaited<ReturnType<WorkConnections['snapshot']>>;
type Retention='once'|'conversation';
type Ticket={keep?:Snapshot;retention?:Retention[];scope:string;task:string;generation:string;fingerprint:string;targets:Destination[];timer:NodeJS.Timeout};
export class TemporaryRunners {
 private pending=new Map<string,Ticket>();
 // Keep the hostname and its known_hosts identity until the shared
 // dispatcher pins the address and checks the current grant after DNS.
 run:typeof runRunner=(row,password,known,op,target)=>
  runRunner(row,password,known,op,target??{row,current:async()=>true});
 prepare(scope:string,task:string,generation:string,text:string,rows:unknown,images?:ImageInput[],keep?:Snapshot,retention?:Retention[]){
  if(!Array.isArray(rows)||!rows.length||rows.length>8||typeof text!=='string'||!text.trim()||text.length>MAX_PROMPT_CHARS||
     this.pending.size>=128)throw Error('invalid_temporary_input');
  const targets=rows.map(parse);
  if(retention&&(retention.length!==targets.length||retention.includes('conversation')!==!!keep))throw Error('invalid_retention');
  if(new Set(targets.map(({runner:r})=>digest([r.host.toLowerCase(),r.port,r.username]))).size!==targets.length)throw Error('duplicate_target');
  const requestId='web-temporary-'+randomUUID();
  const timer=setTimeout(()=>this.drop(requestId),600000);timer.unref();
  this.pending.set(requestId,{keep,retention,scope,task,generation,fingerprint:proof(text,images),targets,timer});
  return {requestId,targets:targets.map(t=>t.key),retention:retention??(keep?'conversation':undefined)};
 }
 // A prepared draft times out. Once the Host accepts it, the input queue
 // owns its lifetime until dispatch, cancellation, or revocation.
 admitted(scope:string,task:string,requestId:string){
  const item=this.pending.get(requestId);
  if(item?.scope===scope&&item.task===task)clearTimeout(item.timer);
 }
 private drop(id:string){
  const item=this.pending.get(id);
  if(item){clearTimeout(item.timer);this.pending.delete(id);for(const row of item.targets)delete row.password;}
 }
 revoke(scope?:string,task?:string,requestId?:string){
  for(const [id,r] of this.pending)if((!requestId||id===requestId)&&(scope===undefined||r.scope===scope)&&(task===undefined||r.task===task))this.drop(id);
 }
 async claim(scope:string,task:string,generation:string,text:string,requestId:string,manager:RunnerManager,images?:ImageInput[],
   bound?:{connections:WorkConnections;project:string;current:()=>boolean}){
  const item=this.pending.get(requestId);
  if(!item||item.scope!==scope||item.task!==task||item.generation!==generation||item.fingerprint!==proof(text,images))
   throw Error('temporary_target_expired');
  clearTimeout(item.timer);
  if(!item.keep){
   this.pending.delete(requestId);
   return item.targets.map(entry=>({key:entry.key,saved:undefined,target:this.destination(task,manager,entry)}));
  }
  try{
   if(!bound||bound.project!==item.keep.project)throw Error('connection_changed');
   const selected=item.targets.filter((_,i)=>item.retention?.[i]!=='once');
   const {rows,previous,epoch}=await bound.connections.save(item.keep,selected,()=>bound.current()&&this.pending.get(requestId)===item);
   const saved=new Map(selected.map((entry,i)=>[entry,rows[i]]));
   return item.targets.map(entry=>{
    const row=saved.get(entry);
    return row?{key:entry.key,saved:{key:row.target,previous,epoch},
     target:this.saved(task,manager,bound.connections,bound.project,row)}:
     {key:entry.key,saved:undefined,target:this.destination(task,manager,{...entry})};
   });
  }finally{this.drop(requestId);}
 }
 saved(task:string,manager:RunnerManager,connections:WorkConnections,project:string,record:SavedConnection){
  const {target,...endpoint}=record;
  const runner:Runner={...endpoint,name:target,id:target,workdir:''};
  const login=async()=>{
   const {row,password}=await connections.login(project,target);
   if(digest(row)!==digest(record))throw Error('connection_changed');
   return password;
  };
  return this.destination(task,manager,{runner},login);
 }
 // Explicit native GUI handoff. A Web one-shot test login stays test-only.
 desktop(task:string,manager:RunnerManager,value:unknown,index:number){
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('invalid_temporary_target');
  const {intent,...endpoint}=value as Record<string,unknown>;
  if((intent!=='assist'&&intent!=='test')||
     Object.keys(endpoint).some(k=>!['host','username','port','password'].includes(k)))
   throw Error('invalid_temporary_target');
  const entry=parse({...endpoint,platform:'windows'},index);
  return {key:entry.key,target:{...this.destination(task,manager,entry,undefined,intent),nativeDesktop:intent as NativeDesktopIntent}};
 }
 private destination(task:string,manager:RunnerManager,entry:Omit<Destination,'key'>,login?:()=>Promise<string|undefined>,desktop?:NativeDesktopIntent){
  const {runner:row}=entry;
  const endpoint=digest([row.host,row.port,row.username,row.platform]);
  const revision=digest([endpoint,row.id]);
  const root=join(manager.root,'temporary');
  let disposed=false;
  // Purpose belongs to the search handle. The registry supplies the
  // dispatch guard for tests and for maintenance, including after DNS.
  const validLogin=async()=>!disposed&&
    (!login||await login().then(()=>true,()=>false))&&!disposed;
  const valid=async()=>(desktop==='assist'||!await manager.testingRestriction(task,'personal',login?revision:undefined))&&await validLogin();
  const endPersonalTurn=()=>{disposed=true;delete entry.password;};
  const run=async(op:RunnerOperation,current:()=>Promise<boolean>=valid)=>{
   if(!await current()||!await validLogin())throw Error('temporary_target_expired');
   await mkdir(root,{mode:0o700,recursive:true});
   const password=login?await login():entry.password;
   if(disposed)throw Error('temporary_target_expired');
   const result=await this.run(row,password,join(root,'known_hosts'),op,{row,current});
   if(isProjectTransfer(op))return result;
   const clean=(s:string)=>password?s.replaceAll(password,'[redacted]'):s;
   return {...result,stdout:clean(result.stdout),stderr:clean(result.stderr)};
  };
  // Use the native SSH trust store, never initialize trust for a handoff.
  // Each subsequent R16 connection still authenticates the host strictly.
  const knownHosts=desktop?join(homedir(),'.ssh','known_hosts'):join(root,'known_hosts');
  let ready=false;
  let preparing:Promise<void>|undefined;
  const prepare=async(check:ConnectionCheck)=>{
   const current=async()=>!check.signal.aborted&&await check.current()&&await valid()&&!check.signal.aborted;
   if(!await current())throw Error('binding_changed');
   const result=await this.run(row,entry.password,knownHosts,{kind:'test',requireKnownHost:true,signal:check.signal},{row,current});
   if(!await current())throw Error('binding_changed');
   if(result.code!==0||!result.stdout.includes('coffee-runner-ready')){
    if(/host key verification failed|host identification has changed|host key is known/i.test(result.stderr))
     throw Error('ssh_host_key_unverified');
    if(result.code===5||/permission denied/i.test(result.stderr))throw Error('ssh_authentication_failed');
    throw Error('desktop_login_probe_failed');
   }
   ready=true;
  };
  return {purpose:'testing' as const,revision,alias:endpoint.slice(0,16),windows:row.platform==='windows',platform:row.platform,
   nativeRoute:()=>({host:row.host,port:row.port,username:row.username,managed:
    !!entry.password||'hasPassword' in row&&row.hasPassword===true}),
   valid,validLogin,endPersonalTurn,runner:{stateRoot:root,workdir:'',run},withConnection:async<T>(
    open:(r:Runner,knownHosts:string,password?:string)=>T,check?:ConnectionCheck):Promise<T>=>{
    if(!login&&!desktop||row.platform!=='windows')throw Error('reusable_login_required');
    if(!await valid())throw Error('binding_changed');
    await mkdir(root,{recursive:true,mode:0o700});
    if(desktop){
     if(!check)throw Error('binding_changed');
     if(!ready)await (preparing??=prepare(check).finally(()=>{preparing=undefined;}));
     if(check.signal.aborted||!await check.current())throw Error('binding_changed');
    }
    const password=login?await login():entry.password;
    if(disposed||check?.signal.aborted)throw Error('binding_changed');
    return open(row,knownHosts,password);
   }};
 }
}
