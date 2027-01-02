// Adapted from Computer Use 28d1593, tools/r16/integration/localsend.mts.
import {randomUUID} from 'node:crypto';
import {isAbsolute} from 'node:path';
import type {Binding,Transfer,TransferRequest,Upload} from '@computer-use/provider';

export type LocalSendFile = {
 operationId:string; local:string; remote:string; bytes:number; sha256:string; signal:AbortSignal;
};
export type Receipt = {
 operationId:string; state:'staged'|'not_sent'|'unknown'; bytes?:number; sha256?:string;
};
// Only the outbound subset of V2's bidirectional service is needed here.
export interface BoundLocalSend {
 send(file:LocalSendFile):Promise<Receipt>;
 status(operationId:string):Promise<Receipt>;
}
export type ServiceEvent = Readonly<Receipt & {via:'prepare'|'send'|'status';bytes:number}>;

export type Host<T> = {
 binding:Binding;
 target:T;
 signal:AbortSignal;
 current(context:Binding,target:T):boolean|Promise<boolean>;
 remainingMs():number;
 reserveMs:number;
 scp?:Upload;
 onStart?:(entry:Readonly<Pick<LocalSendFile,'operationId'|'bytes'|'sha256'>>)=>void|Promise<void>;
 onReceipt?:(event:ServiceEvent)=>void;
 onAttempt?:Transfer['onAttempt'];
 server?:{bind(target:T):BoundLocalSend};
};

/** Pass all three returned fields together to the managed Provider for one binding. */
export function bindR16Transfer<T>(host:Host<T>){
 const {server,target,scp,onReceipt,onAttempt}=host;
 const {scope,task,generation,mode='view',target:{revision,domain='default'}}=host.binding;
 const revoked=new AbortController();
 const signal=AbortSignal.any([host.signal,revoked.signal]);
 // One adapter per managed preparation. R16 probes the original SSH path
 // after an upload exception, before attempting the next data channel.
 let pending:string|undefined;
 async function report(event:ServiceEvent){
  try{await onReceipt?.call(host,Object.freeze(event))}catch{}
 }
 async function current(c:Binding){
  try{
   if(!signal.aborted&&c.scope===scope&&c.task===task&&c.generation===generation&&
      (c.mode??'view')===mode&&c.target.revision===revision&&(c.target.domain??'default')===domain&&
      await host.current(c,target)===true&&!signal.aborted)return true;
  }catch{}
  // An upload rejection alone would allow the Provider to probe and fall back.
  revoked.abort();
  return false;
 }
 async function check(request:TransferRequest){
  if(!await current(request.context))throw Error('binding_changed');
  request.signal.throwIfAborted();
 }
 const transfer:Transfer={
  // R16 reads this once, after checking both the cache and local archive.
  get timeoutMs(){
   const stages=Number(!!server)+Number(!!scp);
   if(!stages)return 180000;
   const left=Math.floor(host.remainingMs()),reserve=host.reserveMs;
   if(!Number.isSafeInteger(left)||!Number.isSafeInteger(reserve)||reserve<0||left-reserve<stages)
    throw Error('transfer_budget_exhausted');
   return Math.min(server?120000:180000,Math.floor((left-reserve)/stages));
  }
 };
 transfer.onAttempt=event=>{
  if(event.method==='localSend'&&pending){
   if(event.state==='verified')pending=undefined;
   else revoked.abort();
  }
  return onAttempt?.call(host,event);
 };
 if(server)transfer.localSend=async input=>{
  if(pending)throw Error('localsend_pending');
  const request={...input,signal:AbortSignal.any([signal,input.signal])};
  await check(request);
  const {size,sha256,signal:attempt}=request;
  const operationId=randomUUID();
  const local=request.source,remote=request.destination.replaceAll('\\','/');
  let service:BoundLocalSend;
  try{
   if(!isAbsolute(local)||!(/^[a-z]:\//i.test(remote)))throw Error('invalid_path');
   service=server.bind(target);
   await check(request);
   if(host.onStart){
    await host.onStart(Object.freeze({operationId,bytes:size,sha256}));
    await check(request);
   }
  }catch{
   void report({operationId,via:'prepare',state:'not_sent',bytes:0});
   await check(request);
   throw Error('localsend_unavailable');
  }
  let via:ServiceEvent['via']='send';
  async function query(call:()=>Promise<Receipt>){
   // status(id) has no signal argument. Stop waiting and discard late replies.
   attempt.throwIfAborted();
   let abort!:()=>void;
   const stop=new Promise<undefined>(resolve=>{abort=()=>resolve(undefined)});
   attempt.addEventListener('abort',abort,{once:true});
   let receipt:Receipt|undefined;
   try{receipt=await Promise.race([call(),stop])}catch{}
   finally{attempt.removeEventListener('abort',abort)}
   try{await check(request)}catch(error){
    void report({operationId,via,state:'unknown',bytes:0});
    throw error;
   }
   return receipt;
  }
  let receipt=await query(()=>{
   pending=operationId;
   return service.send({operationId,local,remote,bytes:size,sha256,signal:attempt});
  });
  if(!receipt||receipt.operationId===operationId&&receipt.state==='unknown'){
   via='status';
   receipt=await query(()=>service.status(operationId));
  }
  const match=receipt?.operationId===operationId?receipt:undefined;
  const ok=match?.state==='staged'&&match.bytes===size&&match.sha256===sha256;
  const state=ok?'staged':match?.state==='not_sent'?'not_sent':'unknown';
  if(state!=='unknown')pending=undefined;
  void report({operationId,via,state,bytes:ok?size:0,...(ok?{sha256}:{})});
  if(!ok)throw Error('localsend_unconfirmed');
 };
 if(scp)transfer.scp=async input=>{
  if(pending)throw Error('localsend_pending');
  const request={...input,signal:AbortSignal.any([signal,input.signal])};
  await check(request);
  try{await scp.call(host,request)}finally{await check(request)}
 };
 return {current,signal,transfer};
}
