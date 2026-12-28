/**
 * Admission for native display pages only. Registry-local symbols keep users
 * separate without retaining a registry, account name or native session ID.
 * Cache hits and complete-history consumers never use this queue.
 */
const MAX_ACTIVE=4, PER_ACCOUNT=2;
const MAX_WAITING=64, WAITING_PER_ACCOUNT=12;
// The web client and its gateway both allow ten seconds for an HTTP page.
const QUEUE_TIMEOUT_MS=5_000;
const active=new Map<symbol,number>();
const waiting=new Map<symbol,Set<()=>void>>();
let running=0,queued=0;
const counters={grants:0,shared:0,cached:0,detached:0,cancelled:0,capacity:0,queueTimeout:0,slowRead:0,readTimeout:0};
const wait:number[]=[],service:number[]=[];
const slowThresholdMs=2000,deadlineMs=8000;
function sample(bucket:number[],ms:number){
 if(bucket.length>=256)bucket.shift();
 bucket.push(Math.max(0,Math.round(ms)));
}
function distribution(bucket:number[]){
 const values=[...bucket].sort((a,b)=>a-b);
 const percentile=(n:number)=>values[Math.ceil(n*values.length)-1]??null;
 return {samples:values.length,p50:percentile(.5),p95:percentile(.95),max:values.at(-1)??null};
}
export function historyObservation(name:'shared'|'cached'|'detached'){counters[name]++;}
export function historyPressure(){
 return {...counters,active:running,waiting:queued,limit:MAX_ACTIVE,waitingLimit:MAX_WAITING,
   slowThresholdMs,deadlineMs,waitMs:distribution(wait),readMs:distribution(service),observedAt:Date.now()};
}
export class HistoryReadBusy extends Error{
 readonly retryAfterMs=1000;
 constructor(readonly pressure:'capacity'|'queue_timeout'|'slow_read'){super('history_read_busy');}
}
export function historyPressureFields(error:unknown){
 return error instanceof HistoryReadBusy?{pressure:error.pressure,retryAfterMs:error.retryAfterMs}:{};
}

function drain(){
 while(running<MAX_ACTIVE){
  // FIFO within a registry. Prefer an unserved account, rotating ties after
  // every grant so a burst of opens cannot reserve all subsequent slots.
  let scope:symbol|undefined;
  for(const key of waiting.keys()){
   const count=active.get(key)??0;
   if(!count){scope=key;break;}
   if(count<PER_ACCOUNT)scope??=key;
  }
  if(scope===undefined)return;
  const line=waiting.get(scope)!;
  const grant=line.values().next().value!;
  grant();
  if(line.size){waiting.delete(scope);waiting.set(scope,line);}
 }
}

function acquire(scope:symbol,signal:AbortSignal){
 return new Promise<void>((resolve,reject)=>{
  signal.throwIfAborted();
  const line=waiting.get(scope)??new Set<()=>void>();
  if(line.size>=WAITING_PER_ACCOUNT||queued>=MAX_WAITING){counters.capacity++;reject(new HistoryReadBusy('capacity'));return;}
  function remove(){
   if(!line.delete(grant))return false;
   queued--;
   if(!line.size)waiting.delete(scope);
   signal.removeEventListener('abort',cancel);
   clearTimeout(timer);
   return true;
  }
  function cancel(){if(remove()){counters.cancelled++;reject(signal.reason);}}
  function grant(){
   if(!remove())return;
   running++;active.set(scope,(active.get(scope)??0)+1);
   resolve();
  }
  const timer=setTimeout(()=>{if(remove()){counters.queueTimeout++;sample(wait,QUEUE_TIMEOUT_MS);reject(new HistoryReadBusy('queue_timeout'));}},QUEUE_TIMEOUT_MS);
  timer.unref();
  signal.addEventListener('abort',cancel,{once:true});
  line.add(grant);waiting.set(scope,line);queued++;
  drain();
 });
}

export async function withHistorySlot<T>(scope:symbol,signal:AbortSignal,read:(signal:AbortSignal)=>Promise<T>):Promise<T>{
 const entered=performance.now();
 await acquire(scope,signal);
 const start=performance.now(),waited=start-entered;
 sample(wait,waited);counters.grants++;
 // Keep the permit until the adapter settles, even if it ignores cancellation.
 // Leave room for the HTTP gateway to return the specific pressure category.
 const deadline=new AbortController(),reader=AbortSignal.any([signal,deadline.signal]);
 const timer=setTimeout(()=>deadline.abort(new HistoryReadBusy('slow_read')),Math.max(1,deadlineMs-waited));
 timer.unref();
 try{
  reader.throwIfAborted();
  const value=await read(reader);
  reader.throwIfAborted();
  return value;
 }catch(error){
  if(signal.aborted)counters.cancelled++;
  else if(deadline.signal.aborted){counters.readTimeout++;throw deadline.signal.reason;}
  throw error;
 }finally{
  clearTimeout(timer);
  const elapsed=performance.now()-start;
  sample(service,elapsed);
  if(elapsed>=slowThresholdMs)counters.slowRead++;
  const remaining=active.get(scope)!-1;
  if(remaining)active.set(scope,remaining);else active.delete(scope);
  running--;
  drain();
 }
}
